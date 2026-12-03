#!/bin/sh
set -eu

grep -Eq '(^| )dsh\.maintenance=1( |$)' /proc/cmdline
[ "$#" -eq 0 ]
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
. /etc/os-release

case "$ID" in
    alpine) exec apk upgrade --update-cache --no-progress ;;
    debian|ubuntu)
        export DEBIAN_FRONTEND=noninteractive
        apt-get update
        exec apt-get --assume-yes upgrade
        ;;
    *) echo 'DSH: No system package updater for this distribution' >&2; exit 126 ;;
esac
