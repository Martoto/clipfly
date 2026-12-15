import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {ClipboardBridge} from './clipboard.js';
import {Daemon} from './daemon.js';
import {Flyout} from './flyout.js';

const SHORTCUTS = {
    'toggle-clipboard': 'clipboard',
    'toggle-emoji': 'emoji',
};

// Settings that bind our default shortcuts to something else: GNOME's
// notification list and GPaste have Super+V, and the IBus emoji prompt takes
// Super+period before the shell sees it. Each holds a list of accelerators,
// or a single one.
const RIVALS = [
    ['org.gnome.shell.keybindings', 'toggle-message-tray'],
    ['org.freedesktop.ibus.panel.emoji', 'hotkey'],
    ['org.gnome.GPaste', 'show-history'],
];

export default class ClipflyExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._daemon = new Daemon(this._settings);
        this._bridge = new ClipboardBridge(this._daemon);
        this._inserting = false;

        this._flyout = new Flyout(this._daemon, this._settings, this.dir.get_child('data'));
        Main.layoutManager.addTopChrome(this._flyout);

        this._flyout.connect('paste', (_flyout, item) => {
            this._flyout.close();
            this._bridge.pasteItem(item);
        });
        // Picking an emoji keeps the flyout open: it lends the keyboard to
        // the window just long enough for the text to arrive.
        this._flyout.connect('insert', (_flyout, text) => {
            if (this._inserting)
                return;
            this._inserting = true;
            this._flyout.suspendGrab();
            this._bridge.insertText(text, this._flyout.inputMethodFocus, () => {
                this._inserting = false;
                this._flyout.resumeGrab();
            });
        });

        this._displaceRivals();
        this._settings.connectObject(
            'changed::toggle-clipboard', () => this._displaceRivals(),
            'changed::toggle-emoji', () => this._displaceRivals(), this);

        // POPUP is the mode the open flyout puts the shell in, so the same
        // shortcut closes it again.
        const modes = Shell.ActionMode.NORMAL | Shell.ActionMode.POPUP;
        for (const [name, tab] of Object.entries(SHORTCUTS)) {
            Main.wm.addKeybinding(name, this._settings,
                Meta.KeyBindingFlags.IGNORE_AUTOREPEAT, modes,
                () => this._flyout.toggle(tab));
        }
    }

    disable() {
        for (const name of Object.keys(SHORTCUTS))
            Main.wm.removeKeybinding(name);
        this._settings.disconnectObject(this);
        this._restoreRivals();

        this._flyout.destroy();
        this._bridge.destroy();
        this._daemon.destroy();
        this._flyout = null;
        this._bridge = null;
        this._daemon = null;
        this._settings = null;
    }

    // Takes our shortcuts out of the rival settings while enabled, leaving
    // their other shortcuts alone, and remembers what to put back.
    _displaceRivals() {
        this._restoreRivals();

        const ours = Object.keys(SHORTCUTS)
            .flatMap(name => this._settings.get_strv(name))
            .map(accelerator => accelerator.toLowerCase());
        const displaced = {};
        for (const [schema, key] of RIVALS) {
            const settings = lookupSettings(schema, key);
            if (!settings)
                continue;
            const theirs = getAccelerators(settings, key);
            const taken = theirs.filter(a => ours.includes(a.toLowerCase()));
            if (!taken.length)
                continue;
            displaced[`${schema} ${key}`] = taken;
            setAccelerators(settings, key, theirs.filter(a => !taken.includes(a)));
        }
        this._settings.set_value('displaced-shortcuts',
            new GLib.Variant('a{sas}', displaced));
    }

    _restoreRivals() {
        const displaced = this._settings.get_value('displaced-shortcuts').deepUnpack();
        for (const [id, taken] of Object.entries(displaced)) {
            const [schema, key] = id.split(' ');
            const settings = lookupSettings(schema, key);
            if (!settings)
                continue;
            const current = getAccelerators(settings, key);
            setAccelerators(settings, key,
                current.concat(taken.filter(a => !current.includes(a))));
        }
        this._settings.reset('displaced-shortcuts');
    }
}

// Null unless the schema is installed and has the key: reading a key that
// does not exist aborts the process.
function lookupSettings(schemaId, key) {
    const schema = Gio.SettingsSchemaSource.get_default().lookup(schemaId, true);
    return schema?.has_key(key) ? new Gio.Settings({settings_schema: schema}) : null;
}

function getAccelerators(settings, key) {
    const value = settings.get_value(key);
    if (value.is_of_type(new GLib.VariantType('as')))
        return value.deepUnpack();
    const accelerator = value.get_string()[0];
    return accelerator ? [accelerator] : [];
}

function setAccelerators(settings, key, accelerators) {
    if (settings.get_value(key).is_of_type(new GLib.VariantType('as')))
        settings.set_strv(key, accelerators);
    else
        settings.set_string(key, accelerators[0] ?? '');
}
