import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {
    FILES_MIMES, GNOME_FILES_MIME, HTML_MIME, IMAGE_MIMES, Kind, TEXT_MIME, TEXT_MIMES,
    URI_LIST_MIME, decode, encode, maxBytes, parseUriList, uriToPath,
} from './store.js';

Gio._promisify(Meta.Selection.prototype, 'transfer_async');

// Set by password managers on secrets that must not be recorded.
const SECRET_MIME = 'x-kde-passwordManagerHint';

// Pasting needs Ctrl+Shift+V in these.
const TERMINALS = /ptyxis|terminal|console|kgx|kitty|alacritty|\bfoot(client)?\b|wezterm|konsole|tilix|ghostty|terminator|guake/i;
// Editors that only take plain text: formatted items are pasted as such.
const PLAIN_TEXT_EDITORS = /\bcode\b|codium|gnome-text-editor|\bgedit\b|\bkate\b|kwrite|sublime_text|\bzed\b|jetbrains|emacs|neovide|gvim/i;
// Takes copied files in the GNOME format; other applications in a URI list.
const FILE_MANAGERS = /nautilus|nemo|caja/i;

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
 * Records clipboard changes into the store and puts history items back:
 * owns the clipboard with the item and injects the paste shortcut.
 */
export class ClipboardBridge {
    constructor(store) {
        this._store = store;
        this._cancellable = new Gio.Cancellable();
        this._ownSource = null;
        // Keeps recordings in the order things were copied.
        this._recording = Promise.resolve();
        // Separate so that a paste landing late cannot cancel an insert.
        this._timers = {paste: 0, insert: 0};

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

    /**
     * Puts a history item on the clipboard and pastes it into the focused
     * window, as plain text if `plain` or if the window takes nothing else.
     */
    async pasteItem(item, plain) {
        const window = global.display.focus_window;
        const app = window ? `${window.get_wm_class()} ${window.get_wm_class_instance()}` : '';
        try {
            const [mime, bytes] = await this.formatFor(item,
                plain || TERMINALS.test(app) || PLAIN_TEXT_EDITORS.test(app),
                FILE_MANAGERS.test(app));
            this._own(mime, bytes);
        } catch (e) {
            this._report(e);
            return;
        }
        this._store.touch(item);
        this._whenReady('paste', () => this._sendPaste());
    }

    /**
     * Resolves to the `[mime, bytes]` of the item to put on the clipboard.
     * The shell can offer a single format, so this picks the one the paste
     * target most likely wants.
     */
    async formatFor(item, plain, fileManager) {
        if (item.kind === Kind.FILES) {
            const list = await this._load(item, URI_LIST_MIME);
            const uris = parseUriList(decode(list));
            if (plain)
                return [TEXT_MIME, encode(uris.map(uriToPath).join('\n'))];
            if (fileManager)
                return [GNOME_FILES_MIME, encode(['copy', ...uris].join('\n'))];
            return [URI_LIST_MIME, list];
        }
        const mime = !plain && this._store.isFormatted(item) ? HTML_MIME : item.formats[0].mime;
        return [mime, await this._load(item, mime)];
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

    async _load(item, mime) {
        const [bytes] = await this._store.blob(item, mime).load_bytes_async(this._cancellable);
        return bytes;
    }

    _onOwnerChanged(type, source) {
        if (type !== Meta.SelectionType.SELECTION_CLIPBOARD ||
            !source || source === this._ownSource)
            return;

        const offered = source.get_mimetypes();
        if (offered.includes(SECRET_MIME))
            return;

        const first = mimes => mimes.find(mime => offered.includes(mime));
        const files = first(FILES_MIMES);
        const text = first(TEXT_MIMES);
        const wanted = [files, text];
        if (text && offered.includes(HTML_MIME))
            wanted.push(HTML_MIME);
        // An image only when there is no text, which would be preferred.
        if (!files && !text)
            wanted.push(first(IMAGE_MIMES));
        const mimes = wanted.filter(Boolean);
        if (!mimes.length)
            return;

        // Started right away: a transfer reads from whoever owns the
        // clipboard at the time.
        const transfers = Promise.all(mimes.map(mime => this._transfer(mime)));
        this._recording = this._recording
            .then(() => transfers)
            .then(contents => this._store.add(new Map(contents.filter(([, bytes]) => bytes))))
            .catch(e => this._report(e));
    }

    // The bytes stay out of the JS heap, in a GLib.Bytes.
    async _transfer(mime) {
        const stream = Gio.MemoryOutputStream.new_resizable();
        try {
            // One byte past the limit, so that the store sees it is too large.
            await this._selection.transfer_async(Meta.SelectionType.SELECTION_CLIPBOARD,
                mime, maxBytes(mime) + 1, stream, this._cancellable);
            if (!stream.is_closed())
                stream.close(null);
            return [mime, stream.steal_as_bytes()];
        } catch (e) {
            this._report(e);
            return [mime, null];
        }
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
        if (!error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
            console.error(`Clipfly: ${error.message}`);
    }
}
