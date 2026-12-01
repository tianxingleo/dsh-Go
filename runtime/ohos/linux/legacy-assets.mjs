// This generation was built with the same BIOS, Linux kernel, Alpine 3.24.4
// riscv64 base and guest protocol. Compatibility is limited to these hashes.
const legacy = 'dc43ad4bd6cef50440b94e74a3ee2dc79a590b091ee4256526a2be430f3d8612';

export function compatibleLinuxAssets(manifest) {
  if (manifest.bios.sha256 === '293610cea7af6c75e4a8337e16c0d62834becbf31ffd9cca35e0c211602349db' &&
      manifest.kernel.sha256 === '293aef345c8e996320de4ca7fc87ff48155a183b3dde00d2f269c8e461b067c5' &&
      manifest.archive.sha256 === '010683db6c73b3ad1c334fc8f93f64ae748ef67ae6d69e964929aeaf8517bff3') return [legacy];
  return [];
}
