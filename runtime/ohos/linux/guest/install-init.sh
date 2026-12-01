#!/bin/sh
mount -t proc proc /proc
mount -t sysfs sys /sys
failed() { echo __DSH_INSTALL_FAILED__; while :; do sleep 3600; done; }
storage=
for arg in $(cat /proc/cmdline); do
    case "$arg" in dsh.storage=*) storage=${arg#dsh.storage=} ;; esac
done
case "$storage" in
    repair|grow|install-grow)
        echo __DSH_INSTALL_CHECK__
        /sbin/e2fsck -fp /dev/vdc
        case "$?" in 0|1) ;; *) failed ;; esac
        if [ "$storage" != repair ]; then
            /usr/sbin/resize2fs /dev/vdc || failed
        fi
        /sbin/e2fsck -fn /dev/vdc || failed
        ;;
    '') ;;
    *) failed ;;
esac
echo __DSH_INSTALL_BEGIN__
mount -t ext4 /dev/vdc /target || failed
case "$storage" in
    repair|grow)
        mount -t tmpfs tmpfs /tmp || failed
        files='sbin/dsh-init usr/local/lib/dsh/guest-agent.py usr/local/lib/dsh/packages.py usr/local/bin/dsh-apk usr/local/bin/python3 usr/lib/python3.14/site-packages/dsh-managed.pth usr/local/lib/dsh/preinstalled'
        tar xzf /dev/vdd -C /tmp $files || failed
        for file in $files; do
            prefix=/target
            for part in $(echo "${file%/*}" | tr / ' '); do
                prefix="$prefix/$part"
                [ ! -L "$prefix" ] || failed
                mkdir -p "$prefix" || failed
            done
            pending=$(mktemp "$prefix/.dsh-migrate.XXXXXXXX") || failed
            [ ! -d "/target/$file" ] && [ ! -L "/target/$file" ] || failed
            cp -p "/tmp/$file" "$pending" && mv -f "$pending" "/target/$file" || failed
        done
        if [ "$(cat /tmp/usr/local/lib/dsh/preinstalled)" = yes ] &&
           [ ! -f /target/workspace/.local/share/dsh-toolbox/manifest.json ] &&
           [ ! -e /target/opt/dsh-toolbox ]; then
            [ ! -L /target/opt ] && [ ! -L /target/opt/dsh-toolbox ] || failed
            tar xzf /dev/vdd -C /target opt/dsh-toolbox usr/local/bin/dsh-tool || failed
        fi
        umount /tmp || failed
        ;;
    *)
        tar xzf /dev/vdb -C /target || failed
        echo __DSH_INSTALL_BASE__
        tar xzf /dev/vdd -C /target || failed
        # Only the newly initialized private tree belongs to the job UID.
        mkdir -p /target/workspace || failed
        chown -R 60081:60081 /target/workspace || failed
        chmod 0700 /target/workspace || failed
        ;;
esac
echo __DSH_INSTALL_TOOLS__
mkdir -p /target/oldroot
mount --move /dev /target/dev || failed
umount /proc || failed
umount /sys || failed
cd /target || failed
pivot_root . oldroot || failed
exec /bin/sh -c 'umount /oldroot || { echo __DSH_INSTALL_FAILED__; while :; do sleep 3600; done; }; echo __DSH_INSTALL_PIVOT__; exec /sbin/dsh-init'
