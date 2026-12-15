import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {EventEmitter} from 'resource:///org/gnome/shell/misc/signals.js';

const NAME = 'io.github.martoto.Clipfly';
const PATH = '/io/github/martoto/Clipfly';
const IFACE = 'io.github.martoto.Clipfly1';

export const KIND_TEXT = 0;
export const KIND_IMAGE = 1;

/**
 * Client of the clipflyd history daemon.
 *
 * `items` mirrors the daemon's list (previews only, never full contents) so
 * the flyout opens without waiting on IPC. Emits `changed` when it differs.
 */
export class Daemon extends EventEmitter {
    constructor(settings) {
        super();
        this.items = [];
        this.available = true;
        this._settings = settings;
        this._cancellable = new Gio.Cancellable();

        this._signalId = Gio.DBus.session.signal_subscribe(
            NAME, IFACE, 'Changed', PATH, null, Gio.DBusSignalFlags.NONE,
            () => this._refresh());
        this._settings.connectObject('changed::history-size',
            () => this._syncLimit(), this);

        this._syncLimit();
        this._refresh();
    }

    destroy() {
        this._cancellable.cancel();
        Gio.DBus.session.signal_unsubscribe(this._signalId);
        this._settings.disconnectObject(this);
    }

    addText(text) {
        this._call('AddText', new GLib.Variant('(s)', [text]));
    }

    /** The daemon consumes the file at `path`; `onError` runs if it never got it or refused it. */
    addImage(path, mime, onError) {
        this._call('AddImage', new GLib.Variant('(ss)', [path, mime]), null, onError);
    }

    touch(id) {
        this._call('Touch', new GLib.Variant('(t)', [id]));
    }

    delete(item) {
        this.items = this.items.filter(i => i !== item);
        this._call('Delete', new GLib.Variant('(t)', [item.id]));
    }

    setPinned(item, pinned) {
        item.pinned = pinned;
        this._call('SetPinned', new GLib.Variant('(tb)', [item.id, pinned]));
    }

    clear() {
        this.items = this.items.filter(i => i.pinned);
        this._call('Clear', null);
        this.emit('changed');
    }

    getText(id, onText) {
        this._call('GetText', new GLib.Variant('(t)', [id]),
            reply => onText(reply.get_child_value(0).get_string()[0]));
    }

    /** Calls back with the Set of ids whose full text contains `query`. */
    search(query, onIds) {
        this._call('Search', new GLib.Variant('(s)', [query]),
            reply => onIds(new Set(reply.recursiveUnpack()[0])));
    }

    _syncLimit() {
        this._call('SetLimit',
            new GLib.Variant('(u)', [this._settings.get_uint('history-size')]));
    }

    _refresh() {
        this._call('List', null, reply => {
            const items = reply.recursiveUnpack()[0].map(
                ([id, kind, pinned, preview, mime, path, thumb, thumbW, thumbH]) =>
                    ({id, kind, pinned, preview, mime, path, thumb, thumbW, thumbH}));
            if (JSON.stringify(items) === JSON.stringify(this.items))
                return;
            this.items = items;
            this.emit('changed');
        });
    }

    _call(method, params, onReply, onError) {
        Gio.DBus.session.call(NAME, PATH, IFACE, method, params, null,
            Gio.DBusCallFlags.NONE, -1, this._cancellable, (bus, result) => {
                let reply;
                try {
                    reply = bus.call_finish(result);
                } catch (e) {
                    if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        return;
                    console.error(`Clipfly: ${method} failed: ${e.message}`);
                    // Errors raised by the daemon itself mean it is running.
                    const name = Gio.DBusError.get_remote_error(e) ?? '';
                    this._setAvailable(!/ServiceUnknown|NameHasNoOwner|Spawn\./.test(name));
                    onError?.();
                    return;
                }
                this._setAvailable(true);
                onReply?.(reply);
            });
    }

    _setAvailable(available) {
        if (this.available === available)
            return;
        this.available = available;
        this.emit('changed');
    }
}
