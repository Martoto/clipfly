import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

import {ClipboardBridge} from './clipboard.js';
import {Flyout} from './flyout.js';
import {Store} from './store.js';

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
        this._store = new Store(this._settings);
        this._bridge = new ClipboardBridge(this._store);
        this._inserting = false;

        this._flyout = new Flyout(this._store, this._settings, this.dir.get_child('data'));
        Main.layoutManager.addTopChrome(this._flyout);

        this._flyout.connectObject('paste', (_flyout, item, plain) => {
            this._flyout.close();
            this._bridge.pasteItem(item, plain);
        }, this);
        // Picking an emoji keeps the flyout open: it lends the keyboard to
        // the window just long enough for the text to arrive.
        this._flyout.connectObject('insert', (_flyout, text) => {
            if (this._inserting)
                return;
            this._inserting = true;
            this._flyout.suspendGrab();
            this._bridge.insertText(text, this._flyout.inputMethodFocus, () => {
                this._inserting = false;
                this._flyout.resumeGrab();
            });
        }, this);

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

        this._showWelcome();
    }

    disable() {
        for (const name of Object.keys(SHORTCUTS))
            Main.wm.removeKeybinding(name);
        this._settings.disconnectObject(this);
        // Locking the screen disables extensions too. Leave the rivals
        // displaced then: handing GPaste its shortcut back makes it ask for
        // it again through the GlobalShortcuts portal, a dialog the user
        // finds open on every unlock.
        if (!Main.sessionMode.isLocked)
            this._restoreRivals();

        this._welcome?.disconnectObject(this);
        this._welcome?.destroy();
        this._welcome = null;
        this._flyout.disconnectObject(this);
        this._flyout.destroy();
        this._bridge.destroy();
        this._store.destroy();
        this._flyout = null;
        this._bridge = null;
        this._store = null;
        this._settings = null;
    }

    // The clipboard history has no shortcut until the user picks one: say
    // where, once.
    _showWelcome() {
        if (this._settings.get_boolean('welcome-shown') ||
            this._settings.get_strv('toggle-clipboard').length > 0)
            return;
        this._settings.set_boolean('welcome-shown', true);

        const source = MessageTray.getSystemSource();
        const notification = new MessageTray.Notification({
            source,
            title: 'Clipfly is recording your clipboard history',
            body: 'Choose a keyboard shortcut to open it, such as Super+V.',
            gicon: new Gio.FileIcon({file: this.dir.resolve_relative_path('icons/clipfly.svg')}),
        });
        notification.addAction('Choose a shortcut', () => this.openPreferences());
        this._welcome = notification;
        this._welcome.connectObject('destroy', () => {
            notification.disconnectObject(this);
            this._welcome = null;
        }, this);
        source.addNotification(notification);
    }

    // Takes our shortcuts out of the rival settings while enabled, leaving
    // their other shortcuts alone, and remembers what to put back. Writes a
    // rival's setting only when it changes, so re-enabling after a lock
    // leaves the rivals untouched.
    _displaceRivals() {
        const ours = Object.keys(SHORTCUTS)
            .flatMap(name => this._settings.get_strv(name))
            .map(accelerator => accelerator.toLowerCase());
        const before = this._settings.get_value('displaced-shortcuts').deepUnpack();
        const displaced = {};
        for (const [schema, key] of RIVALS) {
            const id = `${schema} ${key}`;
            const settings = lookupSettings(schema, key);
            if (!settings)
                continue;
            const current = getAccelerators(settings, key);
            const theirs = current.concat((before[id] ?? []).filter(a => !current.includes(a)));
            const taken = theirs.filter(a => ours.includes(a.toLowerCase()));
            const kept = theirs.filter(a => !taken.includes(a));
            if (taken.length)
                displaced[id] = taken;
            if (kept.length !== current.length || kept.some((a, i) => a !== current[i]))
                setAccelerators(settings, key, kept);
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
