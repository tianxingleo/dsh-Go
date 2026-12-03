#!/bin/sh
set -eu

epoch=
exports=0
maintenance=0
for arg in $(cat /proc/cmdline); do
    case "$arg" in
        dsh.epoch=*) epoch=${arg#dsh.epoch=} ;;
        dsh.exports=1) exports=1 ;;
        dsh.maintenance=1) maintenance=1 ;;
    esac
done
case "$epoch" in ''|*[!0-9a-f]*) exit 1 ;; esac
[ "${#epoch}" = 64 ]
if [ "$maintenance" = 1 ]; then
    set -- --maintenance --no-mounts
elif [ "$exports" = 1 ]; then
    set -- --pty
else
    set -- --pty --no-mounts
fi

for attempt in $(seq 1 30); do
    for entry in /sys/class/virtio-ports/*/name; do
        [ -r "$entry" ] || continue
        [ "$(cat "$entry")" = io.dsh.go.guest ] || continue
        port=${entry%/name}
        port=/dev/${port##*/}
        [ -c "$port" ] || continue
        exec 3<> "$port"
        /usr/bin/python3 -u /usr/local/lib/dsh/guest-agent.py --epoch "$epoch" "$@" <&3 >&3 3>&-
        exec 3>&-
        [ "$maintenance" = 1 ] || umount /workspace
        exec /sbin/poweroff
    done
    sleep 1
done
exit 1
