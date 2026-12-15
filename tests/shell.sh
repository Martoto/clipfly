#!/usr/bin/env bash
# Runs a throwaway headless GNOME Shell with Clipfly loaded, isolated from the
# real session: private D-Bus, private XDG dirs, private Wayland socket.
# Usage: tests/shell.sh [sandbox-dir]   (stays in the foreground)
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
sandbox=${1:-/tmp/clipfly-test}
uuid=clipfly@martoto.github.io

rm -rf "$sandbox"
mkdir -p "$sandbox"/{config,cache,run,bin} "$sandbox/data/gnome-shell/extensions" "$sandbox/data/dbus-1/services"
chmod 700 "$sandbox/run"
ln -s "$repo/extension" "$sandbox/data/gnome-shell/extensions/$uuid"
ln -s "$repo/tests/driver@clipfly.test" "$sandbox/data/gnome-shell/extensions/driver@clipfly.test"
if [ -x "$repo/daemon/target/release/clipflyd" ]; then
    sed "s|@BINDIR@|$repo/daemon/target/release|" \
        "$repo/data/io.github.martoto.Clipfly.service.in" \
        > "$sandbox/data/dbus-1/services/io.github.martoto.Clipfly.service"
fi

export XDG_CONFIG_HOME=$sandbox/config XDG_DATA_HOME=$sandbox/data \
       XDG_CACHE_HOME=$sandbox/cache XDG_RUNTIME_DIR=$sandbox/run
unset WAYLAND_DISPLAY DISPLAY DBUS_SESSION_BUS_ADDRESS

exec dbus-run-session -- bash -c '
    echo "$DBUS_SESSION_BUS_ADDRESS" > "$0/bus"
    gsettings set org.gnome.shell enabled-extensions "['"'driver@clipfly.test', '$uuid'"']"
    gsettings set org.gnome.shell disable-user-extensions false
    gsettings set org.gnome.desktop.interface color-scheme "${CLIPFLY_SCHEME:-prefer-dark}"
    gsettings set org.gnome.desktop.interface enable-animations false
    gsettings set org.gnome.desktop.interface enable-hot-corners false
    gsettings set org.gnome.desktop.notifications show-banners false
    gsettings set org.gnome.shell welcome-dialog-last-shown-version 999
    exec gnome-shell --headless --no-x11 --wayland-display clipfly-test \
        --virtual-monitor "${CLIPFLY_MONITOR:-1280x800}"
' "$sandbox"
