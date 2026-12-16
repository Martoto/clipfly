#!/usr/bin/env -S gjs -m
// Test client: a text view whose contents are mirrored to a file, plus
// actions to put things on the clipboard and to read it back. Driven with
//   gapplication action test.clipfly.App <action> "'<argument>'"
import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk?version=4.0';

const [mirrorPath] = ARGV;
const app = new Gtk.Application({application_id: 'test.clipfly.App'});

app.connect('activate', () => {
    const view = new Gtk.TextView({monospace: true, wrap_mode: Gtk.WrapMode.WORD_CHAR});
    view.buffer.connect('changed',
        () => GLib.file_set_contents(mirrorPath, view.buffer.text));
    GLib.file_set_contents(mirrorPath, '');

    const window = new Gtk.ApplicationWindow({
        application: app,
        title: 'Clipfly test app',
        default_width: 760,
        default_height: 560,
        child: new Gtk.ScrolledWindow({child: view}),
    });
    window.present();

    const clipboard = Gdk.Display.get_default().get_clipboard();
    const bytesOf = text => new GLib.Bytes(new TextEncoder().encode(text));
    const fileBytes = path => Gio.File.new_for_path(path).load_bytes(null)[0];
    const filesContent = paths => Gdk.ContentProvider.new_for_value(
        Gdk.FileList.new_from_array(paths.map(path => Gio.File.new_for_path(path))));
    // Resolves to the text of the clipboard as `mime`, or its size for images.
    const read = mime => new Promise(resolve => clipboard.read_async([mime],
        GLib.PRIORITY_DEFAULT, null, (_clipboard, result) => {
            try {
                const [stream] = clipboard.read_finish(result);
                const sink = Gio.MemoryOutputStream.new_resizable();
                sink.splice(stream, Gio.OutputStreamSpliceFlags.CLOSE_SOURCE |
                    Gio.OutputStreamSpliceFlags.CLOSE_TARGET, null);
                const bytes = sink.steal_as_bytes();
                resolve(mime.startsWith('image/')
                    ? bytes.get_size() : new TextDecoder().decode(bytes.toArray()));
            } catch (e) {
                resolve(`error: ${e.message}`);
            }
        }));

    const actions = {
        'copy-text': text => clipboard.set(text),
        // As a GTK app copies an image: offered as PNG, JPEG, TIFF, ...
        'copy-image': path => {
            const value = new GObject.Value();
            value.init(Gdk.Texture.$gtype);
            value.set_object(Gdk.Texture.new_from_filename(path));
            clipboard.set_content(Gdk.ContentProvider.new_for_value(value));
        },
        'copy-gif': path => clipboard.set_content(
            Gdk.ContentProvider.new_for_bytes('image/gif', fileBytes(path))),
        'copy-secret': text => clipboard.set_content(Gdk.ContentProvider.new_union([
            Gdk.ContentProvider.new_for_bytes('text/plain;charset=utf-8', bytesOf(text)),
            Gdk.ContentProvider.new_for_bytes('x-kde-passwordManagerHint', bytesOf('secret')),
        ])),
        // As a browser copies part of a page: the markup, and its text.
        'copy-html': html => clipboard.set_content(Gdk.ContentProvider.new_union([
            Gdk.ContentProvider.new_for_bytes('text/html', bytesOf(html)),
            Gdk.ContentProvider.new_for_bytes('text/plain;charset=utf-8',
                bytesOf(html.replace(/<[^>]*>/g, ''))),
        ])),
        // As a GTK 4 file manager copies files, one path per line.
        'copy-files': paths => clipboard.set_content(filesContent(paths.split('\n'))),
        'copy-gnome-files': content => clipboard.set_content(
            Gdk.ContentProvider.new_for_bytes('x-special/gnome-copied-files', bytesOf(content))),
        'set-text': text => (view.buffer.text = text),
        // Writes what a paste would offer to the given file, as JSON: each
        // mime type with its text, or its size for images.
        'dump-clipboard': async path => {
            const mimes = clipboard.formats.get_mime_types();
            const contents = await Promise.all(mimes.map(read));
            GLib.file_set_contents(path, JSON.stringify(
                Object.fromEntries(mimes.map((mime, i) => [mime, contents[i]]))));
        },
        // Writes the paths of the files on the clipboard, one per line.
        'read-files': path => clipboard.read_value_async(Gdk.FileList.$gtype,
            GLib.PRIORITY_DEFAULT, null, (_clipboard, result) => {
                let text;
                try {
                    text = clipboard.read_value_finish(result).get_files()
                        .map(file => file.get_path()).join('\n');
                } catch (e) {
                    text = `error: ${e.message}`;
                }
                GLib.file_set_contents(path, text);
            }),
    };
    for (const [name, run] of Object.entries(actions)) {
        const action = new Gio.SimpleAction({name, parameter_type: new GLib.VariantType('s')});
        action.connect('activate', (_action, parameter) => run(parameter.unpack()));
        app.add_action(action);
    }
});

app.run([]);
