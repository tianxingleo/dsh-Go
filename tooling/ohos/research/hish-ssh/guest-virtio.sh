#!/bin/sh
# Start as root after the guest init has mounted proc, sysfs and the user disk.
set -eu

epoch=
for arg in $(cat /proc/cmdline); do
    case "$arg" in dsh.epoch=*) epoch=${arg#dsh.epoch=} ;; esac
done
case "$epoch" in ''|*[!0-9a-f]*) exit 1 ;; esac
[ "${#epoch}" -eq 64 ]

for attempt in $(seq 1 30); do
    for entry in /sys/class/virtio-ports/*/name; do
        [ -r "$entry" ] || continue
        [ "$(cat "$entry")" = io.dsh.go.guest ] || continue
        port=${entry%/name}
        port=/dev/${port##*/}
        [ -c "$port" ] || continue
        exec 3<> "$port"
        /usr/bin/python3 -u /usr/local/lib/dsh/guest-agent.py --no-mounts --epoch "$epoch" <&3 >&3 3>&-
        exec 3>&-
        exec /sbin/poweroff
    done
    sleep 1
done
exit 1
