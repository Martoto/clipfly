#!/usr/bin/env -S gjs -m
// Test client: a text view whose contents are mirrored to a file, plus
// actions to put things on the clipboard. Driven with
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
        'set-text': text => (view.buffer.text = text),
        // Writes "<mime> <byte count>" of what a paste would deliver to the given file.
        'report-clipboard': path => clipboard.read_async(
            ['image/png', 'image/gif', 'text/plain;charset=utf-8'],
            GLib.PRIORITY_DEFAULT, null, (_clipboard, result) => {
                const [stream, mime] = clipboard.read_finish(result);
                const sink = Gio.MemoryOutputStream.new_resizable();
                sink.splice(stream, Gio.OutputStreamSpliceFlags.CLOSE_SOURCE |
                    Gio.OutputStreamSpliceFlags.CLOSE_TARGET, null);
                GLib.file_set_contents(path, `${mime} ${sink.steal_as_bytes().get_size()}`);
            }),
    };
    for (const [name, run] of Object.entries(actions)) {
        const action = new Gio.SimpleAction({name, parameter_type: new GLib.VariantType('s')});
        action.connect('activate', (_action, parameter) => run(parameter.unpack()));
        app.add_action(action);
    }
});

app.run([]);
