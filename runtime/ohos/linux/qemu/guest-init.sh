#!/bin/sh
set -eu

PATH=/sbin:/usr/sbin:/bin:/usr/bin
export PATH

if [ "$#" -gt 0 ] && [ "$1" = run ]; then
    [ -f /run/dsh-guest-ready ] || exit 1
    exec /usr/local/lib/dsh/guest-virtio.sh
fi

if [ "${1:-}" != mounted ]; then
    mount -t proc proc /proc
    mount -t sysfs sysfs /sys
    [ -b /dev/vda ] || mount -t devtmpfs devtmpfs /dev
    mkdir -p /dev/pts
    mount -t devpts devpts /dev/pts
    mount -t tmpfs tmpfs /run
fi

prepare_user_disk() {
    device=/dev/vdb
    [ -b "$device" ] || { echo 'dsh: user disk /dev/vdb missing' >&2; exit 1; }
    kind=$(blkid -p -s TYPE -o value "$device") || {
        status=$?
        # blkid 2 means no signature; ambiguous and I/O failures stay failures.
        [ "$status" = 2 ] || exit "$status"
        kind=
    }
    case "$kind" in
        ext4) ;;
        '')
            grep -Eq '(^| )dsh\.provisionUser=1( |$)' /proc/cmdline ||
                { echo 'dsh: user disk lacks a filesystem' >&2; exit 1; }
            # A partition table is recognized independently from a filesystem.
            if blkid -p -s PTTYPE -o value "$device" >/dev/null; then
                echo 'dsh: refusing to format a partitioned user disk' >&2
                exit 1
            else
                [ "$?" = 2 ] || exit 1
            fi
            blocks=$(cat /sys/class/block/vdb/size)
            [ "$blocks" -ge 256 ] || exit 1
            # Guard both ends against damaged filesystem/partition metadata.
            if ! python3 - "$device" "$blocks" <<'PY'
import os
import sys

sample = 128 * 512
last = int(sys.argv[2]) * 512 - sample
with open(sys.argv[1], 'rb', buffering=0) as device:
    for offset in (0, last):
        data = os.pread(device.fileno(), sample, offset)
        if len(data) != sample or any(data):
            raise SystemExit(1)
PY
            then
                echo 'dsh: refusing to format nonempty or unreadable user disk' >&2
                exit 1
            fi
            mkfs.ext4 -F -q -m 0 "$device"
            ;;
        *) echo 'dsh: unsupported user disk filesystem' >&2; exit 1 ;;
    esac

    preen_user_disk
    geometry=$(LC_ALL=C tune2fs -l "$device")
    count=$(printf '%s\n' "$geometry" | awk '$1 == "Block" && $2 == "count:" { print $3 }')
    block_size=$(printf '%s\n' "$geometry" | awk '$1 == "Block" && $2 == "size:" { print $3 }')
    sectors=$(cat /sys/class/block/vdb/size)
    [ "$count" -gt 0 ] && [ "$block_size" -gt 0 ] || { echo 'dsh: invalid ext4 geometry' >&2; exit 1; }
    if [ "$((sectors * 512 / block_size))" -gt "$count" ]; then
        # The host grows only the QCOW2 device. Confirm ext4 with a full
        # check before enlarging it offline, as required by resize2fs.
        preen_user_disk -f
        resize2fs "$device"
    fi
    mount -t ext4 -o nodev,nosuid "$device" /workspace
    chown 60081:60081 /workspace
    chmod 0700 /workspace
}

preen_user_disk() {
    e2fsck -p "$@" "$device" || {
        status=$?
        # 0 is clean and 1 means preen corrected errors. Do not mount a volume
        # for which e2fsck requests a reboot or manual repair.
        [ "$status" = 1 ] || { echo 'dsh: user disk requires recovery' >&2; exit "$status"; }
    }
}

if grep -Eq '(^| )dsh\.maintenance=1( |$)' /proc/cmdline; then
    [ ! -b /dev/vdb ] || { echo 'dsh: user disk is forbidden during system maintenance' >&2; exit 1; }
else
    prepare_user_disk
fi

# Slirp supplies the router and DNS at its default addresses. An offline VM
# has no matching device or route. IPv6 uses the kernel's router discovery.
ip link set lo up
for interface in /sys/class/net/*; do
    [ -L "$interface/device/driver" ] || continue
    driver=$(readlink "$interface/device/driver")
    [ "${driver##*/}" = virtio_net ] || continue
    name=$(basename "$interface")
    ip link set "$name" up
    ip addr add 10.0.2.15/24 dev "$name"
    ip route add default via 10.0.2.2 dev "$name"
    printf 'nameserver 10.0.2.3\n' > /etc/resolv.conf
    break
done

touch /run/dsh-guest-ready
