#!/usr/bin/env bash
# End-to-end test. Starts a throwaway headless GNOME Shell with the extension
# and daemon from this checkout plus a GTK test client, then drives them with
# real key presses and clicks. Nothing touches the real session.
#
# Usage: tests/run.sh          (CLIPFLY_KEEP=1 keeps the sandbox for inspection)
set -u
repo=$(cd "$(dirname "$0")/.." && pwd)
sandbox=$(mktemp -d /tmp/clipfly-e2e.XXXXXX)
export CLIPFLY_SANDBOX=$sandbox
S=$repo/tests/in-sandbox.sh
assets=$repo/tests/assets
log=$sandbox.log
failures=0

cleanup() {
    # Everything started inside the sandbox session runs with its runtime dir.
    local pid
    for pid in $(pgrep -u "$(id -u)"); do
        grep -qzx "XDG_RUNTIME_DIR=$sandbox/run" "/proc/$pid/environ" 2>/dev/null &&
            kill "$pid" 2>/dev/null
    done
    wait 2>/dev/null
    [ -n "${CLIPFLY_KEEP:-}" ] || rm -rf "$sandbox" "$log"
}
trap cleanup EXIT

# js <code>: evaluates in the shell and prints the JSON result.
js() {
    local out
    out=$(timeout 10 "$S" eval "$1") || { echo "eval failed: $1" >&2; return 1; }
    case $out in
    "(true, '"*) out=${out#"(true, '"}; printf '%s\n' "${out%"')"}" ;;
    '(true, "'*) out=${out#'(true, "'}; printf '%s\n' "${out%'")'}" ;;
    *) echo "eval error: $out" >&2; return 1 ;;
    esac
}
key() { js "T.tap($(printf '"%s",' "$@")); 1" >/dev/null; sleep "${PAUSE:-0.3}"; }
type_text() { local i; for ((i = 0; i < ${#1}; i++)); do PAUSE=0.05 key "${1:i:1}"; done; sleep 0.3; }
click() { js "T.click(...T.centre('$1', ${2:-0})); 1" >/dev/null; sleep 0.5; }
act() { timeout 10 "$S" gapplication action test.clipfly.App "$1" "'$2'"; sleep 0.4; }
app_text() { cat "$sandbox/app-text"; }
items() { js 'T.ext._daemon.items.map(i => (i.pinned ? "*" : "") + (i.preview || i.mime))'; }
open_state() { js '[T.flyout.visible, T.flyout._tab]'; }
wait_for() { # wait_for <description> <command...>: polls until the command succeeds
    local what=$1 i; shift
    for ((i = 0; i < 100; i++)); do "$@" >/dev/null 2>&1 && return 0; sleep 0.2; done
    echo "timed out waiting for $what" >&2; exit 1
}
check() { # check <name> <expected> <actual>
    if [ "$2" = "$3" ]; then
        echo "ok   $1"
    else
        echo "FAIL $1"; echo "       expected: $2"; echo "       actual:   $3"
        failures=$((failures + 1))
    fi
}

"$repo/tests/shell.sh" "$sandbox" >"$log" 2>&1 &
shell_pid=$!
wait_for 'the shell' test -s "$sandbox/bus"
wait_for 'the shell' js 'Main.layoutManager._startingUp === false || null.x'
"$S" gjs -m "$repo/tests/app.js" "$sandbox/app-text" >>"$log" 2>&1 &
app_pid=$!
wait_for 'the test app' js 'global.get_window_actors().length > 0 || null.x'
timeout 10 "$S" eval "$(cat "$repo/tests/helpers.js")" >/dev/null
wait_for 'window focus' js 'global.display.focus_window.title'

check 'extension enabled without error' '""' \
    "$(js 'Main.extensionManager.lookup("clipfly@martoto.github.io").error ?? ""')"
check 'rival shortcuts displaced' "['<Super>m'] ['<Super>semicolon']" \
    "$("$S" gsettings get org.gnome.shell.keybindings toggle-message-tray) $("$S" gsettings get org.freedesktop.ibus.panel.emoji hotkey)"

# --- recording
act copy-text 'first'
act copy-text 'second'
act copy-text 'third'
act copy-secret 'hunter2'
check 'records text, skips password-manager secrets' '["third","second","first"]' "$(items)"
act copy-text 'second'
check 'copying again moves to the front, no duplicate' '["second","third","first"]' "$(items)"

# --- Super+V, keyboard paste
key Super_L v
check 'Super+V opens the clipboard tab' '[true,"clipboard"]' "$(open_state)"
check 'opens just below the text cursor' 'true' \
    "$(js 'const c = Main.inputMethod._cursorRect; T.flyout.x === c.x && T.flyout.y === c.y + c.height + 8')"
check 'newest item has keyboard focus' '"second"' \
    "$(js 'global.stage.get_key_focus()._item.preview')"
key Down
key Return
sleep 0.4
check 'Enter pastes the focused item' 'third' "$(app_text)"
check 'flyout closed after pasting' '[false,"clipboard"]' "$(open_state)"
check 'pasted item moved to the front' '["third","second","first"]' "$(items)"

# --- mouse paste, shortcut toggles
key Super_L v
click clipfly-card 2
check 'clicking a card pastes it' 'thirdfirst' "$(app_text)"
key Super_L v
key Super_L v
check 'Super+V again closes' '[false,"clipboard"]' "$(open_state)"
key Super_L v
js 'T.click(1200, 760); 1' >/dev/null; sleep 0.5
check 'clicking outside closes' '[false,"clipboard"]' "$(open_state)"

# --- placement
key Super_L v
before=$(js '[T.flyout.x, T.flyout.y]')
js 'const [x, y] = T.centre("clipfly-header"); T.drag(x + 120, y, x + 220, y + 60); 1' >/dev/null; sleep 0.8
check 'dragging the tab bar moves the flyout' 'true' \
    "$(js "const [x, y] = $before; T.flyout.x === x + 100 && T.flyout.y === y + 60")"
key Escape
act set-text "$(printf 'line\\n%.0s' {1..24})"
key Super_L v
check 'flips above the text cursor when there is no room below' 'true' \
    "$(js 'const c = Main.inputMethod._cursorRect; T.flyout.y + T.flyout.height + 8 === c.y')"
key Escape
act set-text 'thirdfirst'
key End

# --- pin, delete, clear
key Super_L v
key Control_L p
key Down
key Delete
check 'Ctrl+P pins, Delete removes the focused item' '["*first","second"]' "$(items)"
click clipfly-text-button
check 'Clear all keeps pinned items' '["*first"]' "$(items)"
check 'the daemon agrees' "([(uint64 3, uint32 0, true, 'first', 'text/plain', '', '', uint32 0, uint32 0)],)" \
    "$("$S" gdbus call --session -d io.github.martoto.Clipfly -o /io/github/martoto/Clipfly -m io.github.martoto.Clipfly1.List | sed 's/uint64 [0-9]*/uint64 3/')"
key Escape

# --- search
act copy-text 'alpha beta'
act copy-text 'gamma delta'
key Super_L v
type_text 'bet'
check 'typing filters the history' '["alpha beta"]' \
    "$(js '[...T.ext._flyout._view._cards.values()].filter(c => c.visible).map(c => c._item.preview)')"
key Return
sleep 0.4
check 'Enter in the search box pastes the first match' 'thirdfirstalpha beta' "$(app_text)"
key Super_L period
key Super_L v
check 'a finished search does not filter the next visit' 'true' \
    "$(js '[...T.flyout._view._cards.values()].every(c => c.visible)')"
key Escape

# --- images
act set-text ''
act copy-image "$assets/test.png"
sleep 0.5
check 'records a copied image as PNG with a thumbnail' '[1,"image/png",true]' \
    "$(js 'const i = T.ext._daemon.items[0]; [i.kind, i.mime, i.thumbW > 0 && i.thumbW <= 640]')"
blob=$(js 'T.ext._daemon.items[0].path' | tr -d '"')
act copy-text 'something else'
key Super_L v
key Down
key Return
sleep 0.4
act report-clipboard "$sandbox/report"
check 'pasting an image puts its bytes back on the clipboard' "image/png $(stat -c %s "$blob")" "$(cat "$sandbox/report")"
act copy-gif "$assets/test.gif"
sleep 0.5
act copy-text 'and another'
key Super_L v
key Down
key Return
sleep 0.4
act report-clipboard "$sandbox/report"
check 'a GIF is kept and pasted as a GIF' "image/gif $(stat -c %s "$assets/test.gif")" "$(cat "$sandbox/report")"

# --- emoji, kaomoji
act set-text ''
key Super_L period
check 'Super+. opens the emoji tab' '[true,"emoji"]' "$(open_state)"
type_text 'grin'
key Return
sleep 0.5
check 'picking an emoji types it into the window' '😀' "$(app_text)"
check 'and keeps the flyout open with the keyboard' '[true,"emoji",128]' \
    "$(js '[T.flyout.visible, T.flyout._tab, Main.actionMode]')"
key Escape
js 'T.ext._settings.set_uint("skin-tone", 3); 1' >/dev/null
type_text 'waving'
key Return
sleep 0.5
check 'skin tone applies to emoji that take one' '😀👋🏽' "$(app_text)"
js 'T.flyout.inputMethodFocus = false; 1' >/dev/null
key Control_L Tab
key Return
sleep 0.7
check 'without an input method the pick goes through the clipboard' '😀👋🏽:-)' "$(app_text)"
check 'which does not enter the history' 'false' \
    "$(js 'T.ext._daemon.items.some(i => i.preview === ":-)")')"
check 'picks are remembered as recent' '["k:-)","e👋🏽","e😀"]' \
    "$(js 'T.ext._settings.get_strv("recent")')"
key Escape
check 'Escape closes' 'false' "$(js 'T.flyout.visible')"

# --- persistence, disable
before=$(items)
"$S" pkill -x clipflyd
act copy-text 'after restart'
check 'history survives a daemon restart' "[\"after restart\",${before#[}" "$(items)"
key Super_L v
js 'Main.extensionManager.disableExtension("clipfly@martoto.github.io"); 1' >/dev/null
sleep 0.5
check 'disabling while open releases the keyboard' '1' "$(js 'Main.actionMode')"
check 'disabling restores the rival shortcuts' "['<Super>m', '<Super>v'] ['<Super>semicolon', '<Super>period']" \
    "$("$S" gsettings get org.gnome.shell.keybindings toggle-message-tray) $("$S" gsettings get org.freedesktop.ibus.panel.emoji hotkey)"
if "$S" gsettings list-schemas | grep -qx org.gnome.GPaste; then
    "$S" gsettings set org.gnome.GPaste show-history '<Super>v'
    js 'Main.extensionManager.enableExtension("clipfly@martoto.github.io"); 1' >/dev/null
    sleep 0.5
    check 'GPaste gives up Super+V' "''" "$("$S" gsettings get org.gnome.GPaste show-history)"
    js 'Main.extensionManager.disableExtension("clipfly@martoto.github.io"); 1' >/dev/null
    sleep 0.5
    check 'and gets it back on disable' "'<Super>v'" "$("$S" gsettings get org.gnome.GPaste show-history)"
fi
js 'Main.extensionManager.enableExtension("clipfly@martoto.github.io"); 1' >/dev/null
sleep 0.5
key Super_L v
check 'works again after re-enabling' '[true,"clipboard"]' "$(open_state)"
key Escape

check 'no errors logged by the shell' '' "$(grep -A4 -E 'JS ERROR|Clipfly:' "$log" | grep -B1 -A4 -i clipfly | head -20)"

echo
[ "$failures" -eq 0 ] && echo 'all passed' || echo "$failures failed"
exit "$((failures > 0))"
