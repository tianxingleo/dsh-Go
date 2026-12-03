const defaults = Object.freeze({
  distro: 'alpine', jit: 'auto', cpus: 2, memoryMiB: 1024, sizeGiB: 8,
  network: 'offline', forwards: Object.freeze([]), rootDevice: '/dev/vda', onDemand: false,
  executionStrategy: 'auto', shareWorkspace: true,
});

const integer = (value, low, high) => Number.isInteger(value) && value >= low && value <= high;
export const validQemuDiskSize = value => integer(value, 1, 1024);

export function normalizeQemuProfile(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !Object.hasOwn(defaults, key))) {
    throw new TypeError('Invalid QEMU profile fields');
  }
  const profile = { ...defaults, ...input };
  if (!['alpine', 'ubuntu-24.04', 'debian-12', 'custom'].includes(profile.distro) ||
      !['auto', 'tci', 'jit'].includes(profile.jit) || !integer(profile.cpus, 1, 8) ||
      !integer(profile.memoryMiB, 256, 8192) || !validQemuDiskSize(profile.sizeGiB) ||
      !['auto', 'native-only', 'linux-first'].includes(profile.executionStrategy) ||
      !['offline', 'nat'].includes(profile.network) || typeof profile.onDemand !== 'boolean' ||
      typeof profile.shareWorkspace !== 'boolean' || typeof profile.rootDevice !== 'string' ||
      !/^\/dev\/vda(?:[1-9][0-9]{0,2})?$/.test(profile.rootDevice)) {
    throw new TypeError('Invalid QEMU VM resources or boot profile');
  }
  if (!Array.isArray(profile.forwards) || profile.forwards.length > 16 ||
      (profile.network === 'offline' && profile.forwards.length)) {
    throw new TypeError('QEMU port forwards require NAT and support up to sixteen TCP ports');
  }
  const used = new Set();
  profile.forwards = Object.freeze(profile.forwards.map(rule => {
    if (!rule || !Object.hasOwn(rule, 'hostPort') || !Object.hasOwn(rule, 'guestPort') || Object.keys(rule).length !== 2 || !integer(rule.hostPort, 1, 65535) ||
        !integer(rule.guestPort, 1, 65535) || used.has(rule.hostPort)) {
      throw new TypeError('QEMU forwards require distinct loopback host TCP ports and valid guest ports');
    }
    used.add(rule.hostPort);
    return Object.freeze({ hostPort: rule.hostPort, guestPort: rule.guestPort });
  }));
  return Object.freeze(profile);
}
