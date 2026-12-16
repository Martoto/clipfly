import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Mtk from 'gi://Mtk';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {ClipboardView} from './clipboardView.js';
import {PickerData, PickerView, RecentsView} from './pickerView.js';

// Distance kept from the text cursor / pointer and from the screen edges.
const ANCHOR_GAP = 8;
const EDGE_MARGIN = 8;

// Opening pops the flyout out of the anchor side with a slight overshoot.
const OPEN_SCALE = 0.9;
const OPEN_OFFSET = 10;
const OPEN_MS = 280;
const FADE_IN_MS = 140;
const CLOSE_SCALE = 0.95;
const CLOSE_MS = 140;
// A newly selected tab slides in from the side of the previous one.
const TAB_SLIDE_OFFSET = 24;
const TAB_SLIDE_MS = 220;

const TABS = [
    {id: 'recent', icon: 'document-open-recent-symbolic', title: 'Most recently used'},
    {id: 'emoji', icon: 'face-smile-symbolic', title: 'Emoji'},
    {id: 'kaomoji', glyph: ';-)', title: 'Kaomoji'},
    {id: 'symbols', glyph: 'Ω', title: 'Symbols'},
    {id: 'clipboard', icon: 'edit-paste-symbolic', title: 'Clipboard history'},
];

/**
 * The flyout window: tab bar, search box and one view per tab.
 *
 * Emits `paste` with a history item and whether to paste it as plain text,
 * and `insert` with a string picked from the emoji / kaomoji / symbol tabs.
 */
export const Flyout = GObject.registerClass({
    Signals: {
        'paste': {param_types: [GObject.TYPE_JSOBJECT, GObject.TYPE_BOOLEAN]},
        'insert': {param_types: [GObject.TYPE_STRING]},
    },
}, class Flyout extends St.BoxLayout {
    _init(store, settings, dataDir) {
        super._init({
            style_class: 'clipfly',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            visible: false,
        });

        this._store = store;
        this._settings = settings;
        this._data = new PickerData(dataDir);
        this._views = new Map();
        this._view = null;
        this._tab = null;
        this._grab = null;
        this._resumeFocus = null;
        // From opening until closing starts; the closing animation follows.
        this._isOpen = false;
        this._openedAbove = false;
        /** Whether the focused window had a text field on it when opened. */
        this.inputMethodFocus = false;

        // Capture phase: ahead of the focus manager, which would take Tab.
        this._keys = new Clutter.KeyController();
        this._keys.connect('key-press', () => this._onKeyPress());
        this.add_action_full('clipfly-keys', Clutter.EventPhase.CAPTURE, this._keys);

        const outsideClick = new Clutter.ClickGesture({recognize_on_press: true});
        outsideClick.connect('may-recognize', () => !this.contains(
            global.stage.get_event_actor(outsideClick.get_point_event(0))));
        outsideClick.connect('recognize', () => this.close());
        this.add_action(outsideClick);

        // The tab bar doubles as the handle to drag the flyout by.
        this._header = new St.BoxLayout({style_class: 'clipfly-header', reactive: true});
        const drag = new Clutter.PanGesture();
        let grip;
        drag.connect('recognize', () => {
            const {x, y} = drag.get_begin_centroid_abs();
            grip = {x: x - this.x, y: y - this.y};
        });
        drag.connect('pan-update', () => {
            const {x, y} = drag.get_centroid_abs();
            const monitor = global.display.get_monitor_index_for_rect(
                new Mtk.Rectangle({x, y, width: 1, height: 1}));
            this._moveWithin(Main.layoutManager.getWorkAreaForMonitor(monitor),
                x - grip.x, y - grip.y, this.width, this.height);
        });
        this._header.add_action(drag);
        this.add_child(this._header);

        this._tabButtons = new Map();
        this._indicators = new Map();
        for (const tab of TABS) {
            const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL});
            box.add_child(tab.icon
                ? new St.Icon({icon_name: tab.icon, style_class: 'clipfly-tab-icon', y_expand: true})
                : new St.Label({
                    text: tab.glyph,
                    style_class: 'clipfly-tab-glyph',
                    x_align: Clutter.ActorAlign.CENTER,
                    y_align: Clutter.ActorAlign.CENTER,
                    y_expand: true,
                }));
            const indicator = new St.Widget({
                style_class: 'clipfly-tab-indicator',
                x_align: Clutter.ActorAlign.CENTER,
            });
            indicator.set_pivot_point(0.5, 0.5);
            box.add_child(indicator);
            this._indicators.set(tab.id, indicator);
            const button = new St.Button({
                style_class: 'clipfly-tab',
                can_focus: true,
                accessible_name: tab.title,
                child: box,
            });
            button.connect('clicked', () => this._selectTab(tab.id));
            this._header.add_child(button);
            this._tabButtons.set(tab.id, button);
        }

        this._search = new St.Entry({
            style_class: 'clipfly-search',
            hint_text: 'Search',
            can_focus: true,
        });
        this._search.set_primary_icon(new St.Icon({
            icon_name: 'edit-find-symbolic',
            style_class: 'clipfly-search-icon',
        }));
        const searchText = this._search.clutter_text;
        searchText.connect('text-changed', () => this._view?.setQuery(this._search.text.trim()));
        searchText.connect('activate', () => this._view?.activateFirst());
        this.add_child(this._search);

        global.focus_manager.add_group(this);
        this.connect('destroy', () => {
            global.focus_manager.remove_group(this);
            this._data.destroy();
        });
    }

    toggle(tab) {
        if (!this._isOpen)
            this._open(tab);
        else if (this._tab === tab)
            this.close();
        else
            this._selectTab(tab);
    }

    close() {
        if (!this._isOpen)
            return;
        this._isOpen = false;
        this._releaseGrab();
        this._setResumeFocus(null);
        // Clicks go through to the windows below while it fades out.
        this.reactive = false;
        this.ease({
            opacity: 0,
            scale_x: CLOSE_SCALE,
            scale_y: CLOSE_SCALE,
            duration: CLOSE_MS,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onComplete: () => this.hide(),
        });
    }

    /** Hands the keyboard back to the focused window while staying on screen. */
    suspendGrab() {
        this._setResumeFocus(global.stage.get_key_focus());
        this._releaseGrab();
    }

    resumeGrab() {
        if (!this._isOpen || this._grab)
            return;
        this._takeGrab();
        if (this._resumeFocus)
            this._resumeFocus.grab_key_focus();
        else
            this._focusDefault();
        this._setResumeFocus(null);
    }

    _open(tab) {
        this.inputMethodFocus = Main.inputMethod.currentFocus !== null;
        const anchor = this._findAnchor();

        if (Main.getStyleVariant() === 'light')
            this.add_style_class_name('light');
        else
            this.remove_style_class_name('light');

        // Cut a closing animation short.
        this.remove_all_transitions();
        this.reactive = true;
        this._tab = null;
        this.show();
        this._selectTab(tab);
        this._place(anchor);
        this._isOpen = true;

        this._takeGrab();
        this._focusDefault();

        this.set_pivot_point(0.5, this._openedAbove ? 1 : 0);
        this.set({
            opacity: 0,
            scale_x: OPEN_SCALE,
            scale_y: OPEN_SCALE,
            translation_y: this._openedAbove ? OPEN_OFFSET : -OPEN_OFFSET,
        });
        this.ease({
            opacity: 255,
            duration: FADE_IN_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
        this.ease({
            scale_x: 1,
            scale_y: 1,
            translation_y: 0,
            duration: OPEN_MS,
            mode: Clutter.AnimationMode.EASE_OUT_BACK,
        });
        this._view.animateIn?.();
    }

    _takeGrab() {
        this._grab = Main.pushModal(this, {actionMode: Shell.ActionMode.POPUP});
    }

    _releaseGrab() {
        if (this._grab)
            Main.popModal(this._grab);
        this._grab = null;
    }

    _setResumeFocus(actor) {
        this._resumeFocus?.disconnectObject(this);
        this._resumeFocus = actor;
        actor?.connectObject('destroy', () => (this._resumeFocus = null), this);
    }

    _selectTab(id) {
        if (this._tab === id)
            return;
        const ids = TABS.map(tab => tab.id);
        const direction = Math.sign(ids.indexOf(id) - ids.indexOf(this._tab));
        const sliding = this._isOpen && this._tab !== null;
        this._tab = id;

        for (const [tabId, button] of this._tabButtons) {
            if (tabId === id)
                button.add_style_class_name('selected');
            else
                button.remove_style_class_name('selected');
        }
        const indicator = this._indicators.get(id);
        indicator.scale_x = 0;
        indicator.ease({
            scale_x: 1,
            duration: TAB_SLIDE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_BACK,
        });

        let view = this._views.get(id);
        if (!view) {
            view = this._createView(id);
            this._views.set(id, view);
            this.add_child(view);
        }
        this._view?.hide();
        this._view = view;
        this._search.visible = view.searchable;
        // The box only reports a change, and only to the view current at the
        // time: reset the query of the view being shown explicitly.
        this._search.text = '';
        view.setQuery('');
        view.show();
        view.activate();
        if (sliding) {
            view.set({opacity: 0, translation_x: direction * TAB_SLIDE_OFFSET});
            view.ease({
                opacity: 255,
                translation_x: 0,
                duration: TAB_SLIDE_MS,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        }

        if (this._grab)
            this._focusDefault();
    }

    _createView(id) {
        let view;
        if (id === 'clipboard') {
            view = new ClipboardView(this._store);
            view.connect('paste', (_view, item, plain) => this.emit('paste', item, plain));
        } else {
            view = id === 'recent'
                ? new RecentsView(this._data, this._settings)
                : new PickerView(id, this._data, this._settings);
            view.connect('insert', (_view, text) => this.emit('insert', text));
            view.connect('reset-search', () => (this._search.text = ''));
        }
        return view;
    }

    _focusDefault() {
        if (this._view.searchable && this._view.searchFirst)
            this._search.grab_key_focus();
        else if (!this._view.focusDefault())
            this._tabButtons.get(this._tab).grab_key_focus();
    }

    // The text cursor of the focused window if it reports one, else the
    // pointer if it is over that window, else nothing (centre on the window).
    _findAnchor() {
        const frame = global.display.focus_window?.get_frame_rect();
        const inFrame = (x, y) => !frame ||
            (x >= frame.x && x < frame.x + frame.width &&
             y >= frame.y && y < frame.y + frame.height);

        const caret = Main.inputMethod._cursorRect;
        if (frame && caret && this.inputMethodFocus &&
            caret.width + caret.height > 0 && inFrame(caret.x, caret.y))
            return caret;

        const [x, y] = global.get_pointer();
        if (inFrame(x, y))
            return {x, y, width: 0, height: 0};

        return null;
    }

    _place(anchor) {
        const [, , width, height] = this.get_preferred_size();
        let x, y, monitor;

        if (anchor) {
            monitor = global.display.get_monitor_index_for_rect(new Mtk.Rectangle({
                x: anchor.x, y: anchor.y, width: 1, height: 1,
            }));
        } else {
            monitor = global.display.focus_window.get_monitor();
        }
        const area = Main.layoutManager.getWorkAreaForMonitor(monitor);

        this._openedAbove = false;
        if (anchor) {
            x = anchor.x;
            y = anchor.y + anchor.height + ANCHOR_GAP;
            // No room below: flip above the anchor.
            if (y + height > area.y + area.height - EDGE_MARGIN) {
                y = anchor.y - height - ANCHOR_GAP;
                this._openedAbove = true;
            }
        } else {
            const frame = global.display.focus_window.get_frame_rect();
            x = frame.x + (frame.width - width) / 2;
            y = frame.y + (frame.height - height) / 2;
        }
        this._moveWithin(area, x, y, width, height);
    }

    _moveWithin(area, x, y, width, height) {
        const clamp = (value, min, max) => Math.max(min, Math.min(value, max));
        this.set_position(
            Math.round(clamp(x, area.x + EDGE_MARGIN, area.x + area.width - width - EDGE_MARGIN)),
            Math.round(clamp(y, area.y + EDGE_MARGIN, area.y + area.height - height - EDGE_MARGIN)));
    }

    _cycleTab(step) {
        const ids = TABS.map(tab => tab.id);
        const index = ids.indexOf(this._tab) + step + ids.length;
        this._selectTab(ids[index % ids.length]);
    }

    _onKeyPress() {
        const [, symbol, , char] = this._keys.get_key();
        const [, pressed, latched] = this._keys.get_state();
        const state = pressed | latched;
        const control = state & Clutter.ModifierType.CONTROL_MASK;

        if (symbol === Clutter.KEY_Escape) {
            if (this._search.text)
                this._search.text = '';
            else
                this.close();
            return Clutter.EVENT_STOP;
        }

        if (control && (symbol === Clutter.KEY_Tab || symbol === Clutter.KEY_Page_Down)) {
            this._cycleTab(1);
            return Clutter.EVENT_STOP;
        }
        if (control && (symbol === Clutter.KEY_ISO_Left_Tab || symbol === Clutter.KEY_Page_Up)) {
            this._cycleTab(-1);
            return Clutter.EVENT_STOP;
        }

        if (!this._view.searchable)
            return Clutter.EVENT_PROPAGATE;

        const text = this._search.clutter_text;
        if (global.stage.get_key_focus() === text) {
            if (symbol === Clutter.KEY_Down) {
                this._view.focusDefault();
                return Clutter.EVENT_STOP;
            }
            if (symbol === Clutter.KEY_Up) {
                this._tabButtons.get(this._tab).grab_key_focus();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        }

        // Typing anywhere else in a searchable tab goes to the search box.
        if (symbol === Clutter.KEY_BackSpace && text.text) {
            this._search.grab_key_focus();
            this._search.text = [...text.text].slice(0, -1).join('');
            return Clutter.EVENT_STOP;
        }
        const shortcut = Clutter.ModifierType.CONTROL_MASK |
            Clutter.ModifierType.MOD1_MASK | Clutter.ModifierType.SUPER_MASK;
        if (char > ' ' && char !== '\x7f' && !(state & shortcut)) {
            this._search.grab_key_focus();
            this._search.text += char;
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }
});
