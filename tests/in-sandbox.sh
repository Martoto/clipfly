#!/usr/bin/env bash
# Runs a command inside the session started by tests/shell.sh.
# `tests/in-sandbox.sh eval '<js>'` evaluates JavaScript in that shell and prints the result.
# `tests/in-sandbox.sh shot <file.png>` takes a screenshot of it.
sandbox=${CLIPFLY_SANDBOX:-/tmp/clipfly-test}
export XDG_CONFIG_HOME=$sandbox/config XDG_DATA_HOME=$sandbox/data \
       XDG_CACHE_HOME=$sandbox/cache XDG_RUNTIME_DIR=$sandbox/run \
       WAYLAND_DISPLAY=clipfly-test GDK_BACKEND=wayland
DBUS_SESSION_BUS_ADDRESS=$(cat "$sandbox/bus") || exit 1
export DBUS_SESSION_BUS_ADDRESS
unset DISPLAY

case $1 in
eval)
    exec gdbus call --session -d org.gnome.Shell -o /org/gnome/Shell \
        -m org.gnome.Shell.Eval "$2"
    ;;
shot)
    exec gdbus call --session -d org.gnome.Shell.Screenshot -o /org/gnome/Shell/Screenshot \
        -m org.gnome.Shell.Screenshot.Screenshot false false "$(realpath "$2")"
    ;;
*)
    exec "$@"
    ;;
esac
