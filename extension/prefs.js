import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

/** Shows a shortcut; activating it records a new one. */
const ShortcutRow = GObject.registerClass(
class ShortcutRow extends Adw.ActionRow {
    _init(settings, key, title) {
        super._init({title, activatable: true});
        this._settings = settings;
        this._key = key;

        const label = new Gtk.ShortcutLabel({
            disabled_text: 'Not set',
            valign: Gtk.Align.CENTER,
        });
        const clear = new Gtk.Button({
            icon_name: 'edit-clear-symbolic',
            tooltip_text: 'Remove the shortcut',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        clear.connect('clicked', () => settings.set_strv(key, []));
        this.add_suffix(label);
        this.add_suffix(clear);

        const sync = () => {
            const [accelerator = ''] = settings.get_strv(key);
            label.accelerator = accelerator;
            clear.visible = accelerator !== '';
        };
        settings.connect(`changed::${key}`, sync);
        sync();

        this.connect('activated', () => this._record());
    }

    _record() {
        const dialog = new Adw.AlertDialog({
            heading: this.title,
            body: 'Press the new shortcut, Backspace to remove it or Esc to cancel',
        });
        dialog.add_response('cancel', 'Cancel');

        const keys = new Gtk.EventControllerKey({propagation_phase: Gtk.PropagationPhase.CAPTURE});
        keys.connect('key-pressed', (_keys, keyval, keycode, state) => {
            const modifiers = state & Gtk.accelerator_get_default_mod_mask();
            if (!modifiers && keyval === Gdk.KEY_Escape) {
                dialog.close();
            } else if (!modifiers && keyval === Gdk.KEY_BackSpace) {
                this._settings.set_strv(this._key, []);
                dialog.close();
            } else if (Gtk.accelerator_valid(keyval, modifiers) &&
                       (modifiers || (keyval >= Gdk.KEY_F1 && keyval <= Gdk.KEY_F35))) {
                this._settings.set_strv(this._key,
                    [Gtk.accelerator_name_with_keycode(null, keyval, keycode, modifiers)]);
                dialog.close();
            }
            return Gdk.EVENT_STOP;
        });
        dialog.add_controller(keys);

        // Otherwise the shell keeps shortcuts it handles itself, Super+V
        // among them, from reaching the dialog.
        const surface = this.get_root().get_surface();
        surface.inhibit_system_shortcuts(null);
        dialog.connect('closed', () => surface.restore_system_shortcuts());
        dialog.present(this);
    }
});

export default class ClipflyPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const page = new Adw.PreferencesPage();
        window.add(page);

        const shortcuts = new Adw.PreferencesGroup({title: 'Shortcuts'});
        page.add(shortcuts);
        shortcuts.add(new ShortcutRow(settings, 'toggle-clipboard', 'Clipboard history'));
        shortcuts.add(new ShortcutRow(settings, 'toggle-emoji', 'Emoji picker'));

        const history = new Adw.PreferencesGroup({
            title: 'Clipboard history',
            description: 'Kept in ~/.local/share/clipfly',
        });
        page.add(history);

        const size = new Adw.SpinRow({
            title: 'Items to keep',
            subtitle: 'Pinned items are kept on top of this',
            adjustment: new Gtk.Adjustment({lower: 1, upper: 500, step_increment: 5}),
        });
        settings.bind('history-size', size, 'value', Gio.SettingsBindFlags.DEFAULT);
        history.add(size);
    }
}
