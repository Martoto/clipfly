import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {KIND_IMAGE} from './daemon.js';

const TEXT_MIME = 'text/plain;charset=utf-8';
const TEXT_MIMES = [TEXT_MIME, 'UTF8_STRING', 'text/plain', 'STRING'];
// PNG first: it is what paste targets accept most widely. A GIF is kept as a
// GIF only when the source offers nothing more portable.
const IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/bmp', 'image/gif'];
// Set by password managers on secrets that must not be recorded.
const SECRET_MIME = 'x-kde-passwordManagerHint';

// The daemon ignores anything larger; do not even hand it over.
const MAX_TEXT_BYTES = 4 << 20;
const MAX_IMAGE_BYTES = 32 << 20;

// Pasting needs Ctrl+Shift+V in these.
const TERMINALS = /ptyxis|terminal|console|kgx|kitty|alacritty|\bfoot(client)?\b|wezterm|konsole|tilix|ghostty|terminator|guake/i;

// Time for the focused window to get the keyboard back after the flyout's
// grab is released, before keys are injected.
const FOCUS_RETURN_MS = 40;
const POLL_MS = 10;
// Give up waiting for held modifiers / input-method focus after this long.
const WAIT_LIMIT_MS = 600;
const IM_FOCUS_LIMIT_MS = 150;

const HELD_MODIFIERS = Clutter.ModifierType.SUPER_MASK |
    Clutter.ModifierType.MOD1_MASK |
    Clutter.ModifierType.CONTROL_MASK |
    Clutter.ModifierType.SHIFT_MASK;

/**
 * Records clipboard changes into the daemon and puts history items back:
 * owns the clipboard with the item and injects the paste shortcut.
 */
export class ClipboardBridge {
    constructor(daemon) {
        this._daemon = daemon;
        this._cancellable = new Gio.Cancellable();
        this._ownSource = null;
        // Separate so that a paste landing late cannot cancel an insert.
        this._timers = {paste: 0, insert: 0};

        this._incomingDir = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'clipfly']);
        GLib.mkdir_with_parents(this._incomingDir, 0o700);

        this._keyboard = global.stage.context.get_backend().get_default_seat()
            .create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);

        this._selection = global.display.get_selection();
        this._selection.connectObject('owner-changed',
            (_selection, type, source) => this._onOwnerChanged(type, source), this);
    }

    destroy() {
        this._cancellable.cancel();
        this._selection.disconnectObject(this);
        this._clearTimer('paste');
        this._clearTimer('insert');
        this._keyboard = null;
        this._ownSource = null;
    }

    /** Puts a history item on the clipboard and pastes it into the focused window. */
    pasteItem(item) {
        if (item.kind === KIND_IMAGE) {
            Gio.File.new_for_path(item.path).load_bytes_async(this._cancellable, (file, result) => {
                let bytes;
                try {
                    [bytes] = file.load_bytes_finish(result);
                } catch (e) {
                    this._report(e);
                    return;
                }
                this._pasteBytes(item, item.mime, bytes);
            });
        } else {
            this._daemon.getText(item.id,
                text => this._pasteBytes(item, TEXT_MIME, encode(text)));
        }
    }

    /**
     * Types `text` into the focused window once it has the keyboard back.
     * Goes through the input method when the window has a text field on it,
     * leaving the clipboard alone; otherwise through the clipboard.
     * Calls `onDone` when the window has received it.
     */
    insertText(text, viaInputMethod, onDone) {
        const finish = delay => this._schedule('insert', delay, () => {
            onDone();
            return GLib.SOURCE_REMOVE;
        });
        const viaClipboard = () => {
            this._own(TEXT_MIME, encode(text));
            this._whenReady('insert', () => {
                this._sendPaste();
                finish(FOCUS_RETURN_MS);
            });
        };

        if (!viaInputMethod) {
            viaClipboard();
            return;
        }

        let waited = 0;
        this._schedule('insert', POLL_MS, () => {
            if (Main.inputMethod.currentFocus) {
                Main.inputMethod.commit(text);
                finish(POLL_MS);
            } else if ((waited += POLL_MS) < IM_FOCUS_LIMIT_MS) {
                return GLib.SOURCE_CONTINUE;
            } else {
                viaClipboard();
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _onOwnerChanged(type, source) {
        if (type !== Meta.SelectionType.SELECTION_CLIPBOARD ||
            !source || source === this._ownSource)
            return;

        const mimes = source.get_mimetypes();
        if (mimes.includes(SECRET_MIME))
            return;

        if (TEXT_MIMES.some(m => mimes.includes(m))) {
            // A string is never longer in UTF-16 units than in UTF-8 bytes.
            St.Clipboard.get_default().get_text(St.ClipboardType.CLIPBOARD, (_clipboard, text) => {
                if (text && text.length <= MAX_TEXT_BYTES && !this._cancellable.is_cancelled())
                    this._daemon.addText(text);
            });
            return;
        }

        const mime = IMAGE_MIMES.find(m => mimes.includes(m));
        if (mime)
            this._captureImage(mime);
    }

    // Streams the image straight into a file the daemon picks up, so the
    // bytes never enter the shell's JS heap.
    _captureImage(mime) {
        const path = GLib.build_filenamev([this._incomingDir, GLib.uuid_string_random()]);
        const file = Gio.File.new_for_path(path);
        const discard = () => file.delete_async(GLib.PRIORITY_DEFAULT, null, null);

        file.create_async(Gio.FileCreateFlags.PRIVATE, GLib.PRIORITY_DEFAULT,
            this._cancellable, (_file, createResult) => {
                let stream;
                try {
                    stream = file.create_finish(createResult);
                } catch (e) {
                    this._report(e);
                    return;
                }
                // One byte past the limit, so that an oversized image is cut
                // short and refused by the daemon instead of filling the disk.
                this._selection.transfer_async(Meta.SelectionType.SELECTION_CLIPBOARD,
                    mime, MAX_IMAGE_BYTES + 1, stream, this._cancellable, (selection, transferResult) => {
                        try {
                            selection.transfer_finish(transferResult);
                            if (!stream.is_closed())
                                stream.close(null);
                        } catch (e) {
                            this._report(e);
                            discard();
                            return;
                        }
                        this._daemon.addImage(path, mime, discard);
                    });
            });
    }

    _pasteBytes(item, mime, bytes) {
        this._own(mime, bytes);
        this._daemon.touch(item.id);
        this._whenReady('paste', () => this._sendPaste());
    }

    // Our own source is recognised in _onOwnerChanged and not recorded again.
    _own(mime, bytes) {
        this._ownSource = Meta.SelectionSourceMemory.new(mime, bytes);
        this._selection.set_owner(Meta.SelectionType.SELECTION_CLIPBOARD, this._ownSource);
    }

    // Runs `action` once the window has focus back and the user has let go of
    // the modifiers of the shortcut that opened the flyout, which would
    // otherwise combine with the injected keys.
    _whenReady(slot, action) {
        let waited = 0;
        this._schedule(slot, FOCUS_RETURN_MS, () => {
            const [, , modifiers] = global.get_pointer();
            if ((modifiers & HELD_MODIFIERS) && (waited += FOCUS_RETURN_MS) < WAIT_LIMIT_MS)
                return GLib.SOURCE_CONTINUE;
            action();
            return GLib.SOURCE_REMOVE;
        });
    }

    // Runs `callback` every `interval` ms until it returns SOURCE_REMOVE,
    // replacing whatever the slot was waiting on. The callback may schedule
    // the slot's next step itself.
    _schedule(slot, interval, callback) {
        this._clearTimer(slot);
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, interval, () => {
            // Cleared first so that the callback can schedule the next step.
            this._timers[slot] = 0;
            if (callback() !== GLib.SOURCE_CONTINUE)
                return GLib.SOURCE_REMOVE;
            this._timers[slot] = id;
            return GLib.SOURCE_CONTINUE;
        });
        this._timers[slot] = id;
    }

    _sendPaste() {
        const window = global.display.focus_window;
        const keys = [Clutter.KEY_Control_L];
        if (window && TERMINALS.test(`${window.get_wm_class()} ${window.get_wm_class_instance()}`))
            keys.push(Clutter.KEY_Shift_L);
        keys.push(Clutter.KEY_v);

        for (const key of keys)
            this._keyboard.notify_keyval(GLib.get_monotonic_time(), key, Clutter.KeyState.PRESSED);
        for (const key of keys.reverse())
            this._keyboard.notify_keyval(GLib.get_monotonic_time(), key, Clutter.KeyState.RELEASED);
    }

    _clearTimer(slot) {
        if (this._timers[slot])
            GLib.source_remove(this._timers[slot]);
        this._timers[slot] = 0;
    }

    _report(error) {
        if (!error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
            console.error(`Clipfly: ${error.message}`);
    }
}

function encode(text) {
    return new GLib.Bytes(new TextEncoder().encode(text));
}
