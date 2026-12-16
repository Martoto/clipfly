import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {EventEmitter} from 'resource:///org/gnome/shell/misc/signals.js';

Gio._promisify(Gio.File.prototype, 'load_bytes_async');
Gio._promisify(Gio.File.prototype, 'replace_contents_bytes_async', 'replace_contents_finish');
Gio._promisify(Gio.File.prototype, 'delete_async');
Gio._promisify(Gio.File.prototype, 'enumerate_children_async');
Gio._promisify(Gio.FileEnumerator.prototype, 'next_files_async');

export const Kind = {TEXT: 0, IMAGE: 1, FILES: 2};

export const TEXT_MIME = 'text/plain;charset=utf-8';
export const HTML_MIME = 'text/html';
export const URI_LIST_MIME = 'text/uri-list';
export const GNOME_FILES_MIME = 'x-special/gnome-copied-files';
// In order of preference.
export const TEXT_MIMES = [TEXT_MIME, 'UTF8_STRING', 'text/plain', 'STRING'];
export const FILES_MIMES = [GNOME_FILES_MIME, URI_LIST_MIME];
// PNG first: it is what paste targets accept most widely. A GIF is kept as a
// GIF only when the source offers nothing more portable.
export const IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/bmp', 'image/gif'];

// File name extension of each format an item can hold.
const EXTENSIONS = {
    [TEXT_MIME]: 'txt',
    [HTML_MIME]: 'html',
    [URI_LIST_MIME]: 'uris',
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/bmp': 'bmp',
    'image/gif': 'gif',
};

const PREVIEW_LINES = 6;
const PREVIEW_CHARS = 400;
const FILES_PREVIEW_CHARS = 4000;
const THUMB_WIDTH = 640;
const THUMB_HEIGHT = 320;

// Markup that pasting as plain text would lose. Browsers wrap even a single
// copied word in styled <span>s, which does not count.
const FORMATTING = /<(?:a|b|strong|i|em|u|s|del|mark|sub|sup|code|pre|blockquote|h[1-6]|ul|ol|li|table|img)[\s>]|font-weight:\s*(?:bold|[6-9]00)|font-style:\s*italic|text-decoration[^;"']*underline/i;

/** Largest content of type `mime` that is recorded. */
export function maxBytes(mime) {
    if (IMAGE_MIMES.includes(mime))
        return 32 << 20;
    if (mime === HTML_MIME)
        return 16 << 20;
    if (FILES_MIMES.includes(mime))
        return 1 << 20;
    return 4 << 20;
}

/** The URIs in the text of a `text/uri-list`. */
export function parseUriList(text) {
    return text.split(/\r?\n/).map(line => line.trim())
        .filter(line => line && !line.startsWith('#'));
}

export function uriToPath(uri) {
    return Gio.File.new_for_uri(uri).get_path() ?? uri;
}

export function encode(text) {
    return new GLib.Bytes(new TextEncoder().encode(text));
}

export function decode(bytes) {
    const data = bytes.toArray();
    if (data[0] === 0xff && data[1] === 0xfe)
        return new TextDecoder('utf-16le').decode(data);
    if (data[0] === 0xfe && data[1] === 0xff)
        return new TextDecoder('utf-16be').decode(data);
    return new TextDecoder().decode(data);
}

/**
 * The clipboard history, kept in ~/.local/share/clipfly: `index.json` lists
 * the items, newest first, and `blobs/` holds one file per format of each.
 *
 * An item is `{id, kind, pinned, preview, formats, thumb_w, thumb_h, files}`
 * where `formats` is a list of `{mime, size, hash}` and `files` counts the
 * files of a FILES item. Emits `changed` when items are added or reordered.
 */
export class Store extends EventEmitter {
    constructor(settings) {
        super();
        /** Newest first. */
        this.items = [];
        this._settings = settings;
        this._cancellable = new Gio.Cancellable();
        this._searchCancellable = null;
        this._nextId = 1;
        this._loaded = false;
        this._saving = false;
        this._saveAgain = false;

        this._dir = Gio.File.new_for_path(
            GLib.build_filenamev([GLib.get_user_data_dir(), 'clipfly']));
        this._index = this._dir.get_child('index.json');
        this._blobs = this._dir.get_child('blobs');
        this._thumbs = this._dir.get_child('thumbs');

        this._settings.connectObject('changed::history-size', () => {
            if (this._evict()) {
                this._save();
                this.emit('changed');
            }
        }, this);

        // Additions wait for the history to be loaded and for each other.
        this._queue = this._load().catch(e => this._report(e));
    }

    destroy() {
        this._cancellable.cancel();
        this._searchCancellable?.cancel();
        this._settings.disconnectObject(this);
    }

    blob(item, mime) {
        return this._blobs.get_child(`${item.id}.${EXTENSIONS[mime]}`);
    }

    thumbnail(item) {
        return this._thumbs.get_child(`${item.id}.png`);
    }

    /** Whether the item has formatting that pasting it as plain text drops. */
    isFormatted(item) {
        return item.formats.some(format => format.mime === HTML_MIME);
    }

    /** Records clipboard contents: a Map of mime type to GLib.Bytes. */
    add(contents) {
        this._queue = this._queue
            .then(() => this._add(contents))
            .catch(e => this._report(e));
        return this._queue;
    }

    /** Moves the item to the front, as when it is pasted. */
    touch(item) {
        const pos = this._position(item);
        if (pos > 0)
            this._moveToFront(pos);
    }

    delete(item) {
        const pos = this._position(item);
        if (pos < 0)
            return;
        this._removeFiles(this.items[pos]);
        this.items.splice(pos, 1);
        this._save();
    }

    setPinned(item, pinned) {
        const pos = this._position(item);
        if (pos < 0)
            return;
        this.items[pos].pinned = pinned;
        this._save();
    }

    /** Removes all but the pinned items. */
    clear() {
        const removed = this.items.filter(item => !item.pinned);
        if (!removed.length)
            return;
        removed.forEach(item => this._removeFiles(item));
        this.items = this.items.filter(item => item.pinned);
        this._save();
        this.emit('changed');
    }

    /** Resolves to the Set of ids of the items whose full text contains `query`. */
    async search(query) {
        this._searchCancellable?.cancel();
        const cancellable = this._searchCancellable = new Gio.Cancellable();
        const needle = query.toLowerCase();
        const decoder = new TextDecoder();
        const items = this.items.slice();

        const found = await Promise.all(items.map(async item => {
            if (item.kind === Kind.FILES)
                return item.preview.toLowerCase().includes(needle);
            if (item.kind !== Kind.TEXT)
                return false;
            try {
                const [bytes] = await this.blob(item, TEXT_MIME).load_bytes_async(cancellable);
                return decoder.decode(bytes.toArray()).toLowerCase().includes(needle);
            } catch (e) {
                if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    throw e;
                return false;
            }
        }));
        return new Set(items.filter((_item, i) => found[i]).map(item => item.id));
    }

    async _load() {
        for (const dir of [this._blobs, this._thumbs])
            GLib.mkdir_with_parents(dir.get_path(), 0o700);

        let index = {items: []};
        try {
            const [bytes] = await this._index.load_bytes_async(this._cancellable);
            index = JSON.parse(decode(bytes));
            if (!Array.isArray(index?.items))
                throw new SyntaxError('no item list');
        } catch (e) {
            if (e instanceof SyntaxError)
                this._setAside(e);
            else if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                throw e;
        }

        const blobs = await this._list(this._blobs);
        const thumbs = await this._list(this._thumbs);
        const items = index.items.filter(item => {
            if (!Number.isInteger(item?.id))
                return false;
            // Saved by Clipfly 1, which kept a single format per item.
            item.formats ??= [{
                mime: item.kind === Kind.TEXT ? TEXT_MIME : item.mime,
                size: item.len,
            }];
            return Object.values(Kind).includes(item.kind) &&
                item.formats.every(format => EXTENSIONS[format.mime] &&
                    blobs.has(this.blob(item, format.mime).get_basename()));
        });
        for (const item of items) {
            if (!thumbs.has(this.thumbnail(item).get_basename()))
                item.thumb_w = item.thumb_h = 0;
        }

        const referenced = new Set(items.flatMap(item => [
            ...item.formats.map(format => this.blob(item, format.mime).get_basename()),
            this.thumbnail(item).get_basename(),
        ]));
        for (const [dir, names] of [[this._blobs, blobs], [this._thumbs, thumbs]]) {
            for (const name of names) {
                if (!referenced.has(name))
                    dir.get_child(name).delete_async(GLib.PRIORITY_LOW, null).catch(() => {});
            }
        }

        this.items = items;
        this._nextId = Math.max(index.next_id ?? 1, ...items.map(item => item.id + 1));
        this._loaded = true;
        if (this._evict() || items.length !== index.items.length)
            this._save();
        this.emit('changed');
    }

    // Moves a history whose index cannot be read out of the way, where it is
    // never pruned, and starts an empty one.
    _setAside(error) {
        const aside = this._dir.get_parent().get_child(
            `clipfly-unreadable-${GLib.DateTime.new_now_local().format('%Y%m%d-%H%M%S')}`);
        console.warn(`Clipfly: unreadable history moved to ${aside.get_path()}: ${error.message}`);
        this._dir.move(aside, Gio.FileCopyFlags.NONE, null, null);
        for (const dir of [this._blobs, this._thumbs])
            GLib.mkdir_with_parents(dir.get_path(), 0o700);
    }

    async _list(dir) {
        const names = new Set();
        const enumerator = await dir.enumerate_children_async('standard::name',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, GLib.PRIORITY_DEFAULT, this._cancellable);
        for (;;) {
            const infos = await enumerator.next_files_async(100, GLib.PRIORITY_DEFAULT, this._cancellable);
            if (!infos.length)
                break;
            infos.forEach(info => names.add(info.get_name()));
        }
        enumerator.close(null);
        return names;
    }

    async _add(contents) {
        if (!this._loaded)
            return;
        for (const [mime, bytes] of contents) {
            if (bytes.get_size() > maxBytes(mime))
                contents.delete(mime);
        }
        const entry = classify(contents);
        if (!entry)
            return;

        for (const format of entry.formats)
            format.hash = GLib.compute_checksum_for_bytes(GLib.ChecksumType.SHA256, format.bytes);
        const same = this.items.findIndex(item =>
            item.kind === entry.kind && sameFormats(item.formats, entry.formats));
        if (same >= 0) {
            this._moveToFront(same);
            return;
        }

        const item = {
            id: this._nextId++,
            kind: entry.kind,
            pinned: false,
            preview: entry.preview,
            formats: entry.formats.map(({mime, bytes, hash}) => ({mime, size: bytes.get_size(), hash})),
            thumb_w: 0,
            thumb_h: 0,
            files: entry.files,
        };
        try {
            await Promise.all(entry.formats.map(({mime, bytes}) =>
                this.blob(item, mime).replace_contents_bytes_async(bytes, null, false,
                    Gio.FileCreateFlags.PRIVATE, this._cancellable)));
            if (item.kind === Kind.IMAGE)
                await this._makeThumbnail(item, entry.formats[0].bytes);
        } catch (e) {
            this._removeFiles(item);
            throw e;
        }

        this.items.unshift(item);
        this._evict();
        this._save();
        this.emit('changed');
    }

    // Decodes and scales down in GdkPixbuf's worker threads. An image it cannot
    // decode is kept without a thumbnail.
    async _makeThumbnail(item, bytes) {
        const cancellable = this._cancellable;
        try {
            const [format, width, height] = await pixbufCall(callback =>
                GdkPixbuf.Pixbuf.get_file_info_async(this.blob(item, item.formats[0].mime).get_path(),
                    cancellable, callback), GdkPixbuf.Pixbuf.get_file_info_finish);
            if (!format)
                return;
            const fit = Math.min(1, THUMB_WIDTH / width, THUMB_HEIGHT / height);
            const pixbuf = await pixbufCall(callback =>
                GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(Gio.MemoryInputStream.new_from_bytes(bytes),
                    Math.max(1, Math.round(width * fit)), Math.max(1, Math.round(height * fit)),
                    true, cancellable, callback), GdkPixbuf.Pixbuf.new_from_stream_finish);
            const png = Gio.MemoryOutputStream.new_resizable();
            await pixbufCall(callback => pixbuf.save_to_streamv_async(png, 'png', [], [], cancellable, callback),
                GdkPixbuf.Pixbuf.save_to_stream_finish);
            png.close(null);
            await this.thumbnail(item).replace_contents_bytes_async(png.steal_as_bytes(), null, false,
                Gio.FileCreateFlags.PRIVATE, cancellable);
            item.thumb_w = pixbuf.width;
            item.thumb_h = pixbuf.height;
        } catch (e) {
            if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                throw e;
            console.warn(`Clipfly: no thumbnail for a copied ${item.formats[0].mime}: ${e.message}`);
        }
    }

    _position(item) {
        return this.items.findIndex(it => it.id === item.id);
    }

    _moveToFront(pos) {
        if (pos === 0)
            return;
        this.items.unshift(...this.items.splice(pos, 1));
        this._save();
        this.emit('changed');
    }

    // Drops the oldest unpinned items beyond the history size.
    _evict() {
        let room = this._settings.get_uint('history-size');
        const kept = this.items.filter(item => item.pinned || room-- > 0);
        if (kept.length === this.items.length)
            return false;
        this.items.filter(item => !kept.includes(item)).forEach(item => this._removeFiles(item));
        this.items = kept;
        return true;
    }

    _removeFiles(item) {
        const files = item.formats.map(format => this.blob(item, format.mime));
        if (item.kind === Kind.IMAGE)
            files.push(this.thumbnail(item));
        for (const file of files)
            file.delete_async(GLib.PRIORITY_LOW, null).catch(() => {});
    }

    // Writes are not cancelled on disable, so that the last change is kept.
    _save() {
        if (!this._loaded)
            return;
        if (this._saving) {
            this._saveAgain = true;
            return;
        }
        this._saving = true;
        const index = {
            next_id: this._nextId,
            items: this.items.map(({id, kind, pinned, preview, formats, thumb_w, thumb_h, files}) =>
                ({id, kind, pinned, preview, formats, thumb_w, thumb_h, files})),
        };
        this._index.replace_contents_bytes_async(encode(JSON.stringify(index)), null, false,
            Gio.FileCreateFlags.REPLACE_DESTINATION | Gio.FileCreateFlags.PRIVATE, null)
            .catch(e => console.error(`Clipfly: cannot save the history: ${e.message}`))
            .finally(() => {
                this._saving = false;
                if (this._saveAgain) {
                    this._saveAgain = false;
                    this._save();
                }
            });
    }

    _report(error) {
        if (!error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
            console.error(`Clipfly: ${error.message}`);
    }
}

/**
 * Turns what an application offered into an item: files if it copied local
 * files, else text, kept with its HTML when that carries formatting, else an
 * image. Returns `{kind, formats: [{mime, bytes}], preview, files}` or null.
 */
function classify(contents) {
    const special = contents.get(GNOME_FILES_MIME);
    const list = contents.get(URI_LIST_MIME);
    // The first line of the GNOME format says whether the files were cut or
    // copied; pasting from the history always copies.
    const uris = special ? parseUriList(decode(special)).slice(1)
        : list ? parseUriList(decode(list)) : [];
    if (uris.length && uris.every(uri => uri.startsWith('file://'))) {
        return {
            kind: Kind.FILES,
            formats: [{mime: URI_LIST_MIME, bytes: encode(`${uris.join('\r\n')}\r\n`)}],
            preview: uris.map(uriToPath).join('\n').slice(0, FILES_PREVIEW_CHARS),
            files: uris.length,
        };
    }

    const textMime = TEXT_MIMES.find(mime => contents.has(mime));
    if (textMime) {
        const text = decode(contents.get(textMime));
        if (!text.trim())
            return null;
        const formats = [{mime: TEXT_MIME, bytes: encode(text)}];
        const html = contents.get(HTML_MIME);
        if (html && FORMATTING.test(decode(html)))
            formats.push({mime: HTML_MIME, bytes: html});
        return {kind: Kind.TEXT, formats, preview: preview(text), files: 0};
    }

    const imageMime = IMAGE_MIMES.find(mime => contents.has(mime));
    if (imageMime) {
        return {
            kind: Kind.IMAGE,
            formats: [{mime: imageMime, bytes: contents.get(imageMime)}],
            preview: '',
            files: 0,
        };
    }
    return null;
}

function sameFormats(a, b) {
    return a.length === b.length && a.every((format, i) =>
        format.mime === b[i].mime && format.size === b[i].bytes.get_size() && format.hash === b[i].hash);
}

function preview(text) {
    // Twice the characters, as a character may take two UTF-16 units.
    const head = text.trim().slice(0, 2 * PREVIEW_CHARS).replaceAll('\r\n', '\n');
    return [...head].slice(0, PREVIEW_CHARS).join('')
        .split('\n').slice(0, PREVIEW_LINES).join('\n').trimEnd();
}

// GdkPixbuf's finish functions are static, which Gio._promisify does not handle.
function pixbufCall(start, finish) {
    return new Promise((resolve, reject) => start((_source, result) => {
        try {
            resolve(finish(result));
        } catch (e) {
            reject(e);
        }
    }));
}
