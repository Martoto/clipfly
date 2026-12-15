import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class ClipflyPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const page = new Adw.PreferencesPage();
        window.add(page);

        const history = new Adw.PreferencesGroup({title: 'Clipboard history'});
        page.add(history);

        const size = new Adw.SpinRow({
            title: 'Items to keep',
            subtitle: 'Pinned items are kept on top of this',
            adjustment: new Gtk.Adjustment({lower: 1, upper: 500, step_increment: 5}),
        });
        settings.bind('history-size', size, 'value', Gio.SettingsBindFlags.DEFAULT);
        history.add(size);

        const shortcuts = new Adw.PreferencesGroup({
            title: 'Shortcuts',
            // The description is Pango markup.
            description: 'Written like &lt;Super&gt;v or &lt;Control&gt;&lt;Alt&gt;h',
        });
        page.add(shortcuts);
        shortcuts.add(this._shortcutRow(settings, 'toggle-clipboard', 'Clipboard history'));
        shortcuts.add(this._shortcutRow(settings, 'toggle-emoji', 'Emoji picker'));
    }

    _shortcutRow(settings, key, title) {
        const row = new Adw.EntryRow({
            title,
            text: settings.get_strv(key)[0] ?? '',
            show_apply_button: true,
        });
        row.connect('apply', () => {
            const [valid, keyval] = Gtk.accelerator_parse(row.text);
            if (row.text === '') {
                settings.set_strv(key, []);
            } else if (valid && keyval !== 0) {
                settings.set_strv(key, [row.text]);
            } else {
                row.add_css_class('error');
                return;
            }
            row.remove_css_class('error');
        });
        return row;
    }
}
