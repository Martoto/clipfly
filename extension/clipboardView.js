import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {ensureActorVisibleInScrollView} from 'resource:///org/gnome/shell/misc/animationUtils.js';

import {KIND_IMAGE} from './daemon.js';

// Largest size an image preview is shown at, in logical pixels.
const THUMB_MAX_WIDTH = 284;
const THUMB_MAX_HEIGHT = 140;

// A wrapped label that may be cut short with an ellipsis has a minimum height
// of one line, and scrolled content is laid out at its minimum height. Ask
// for the natural height (capped by max-height in the stylesheet) instead.
const PreviewLabel = GObject.registerClass(
class PreviewLabel extends St.Label {
    vfunc_get_preferred_height(forWidth) {
        const [, natural] = super.vfunc_get_preferred_height(forWidth);
        return [natural, natural];
    }
});

/** The clipboard history tab: one card per item, newest first. */
export const ClipboardView = GObject.registerClass({
    Signals: {
        'paste': {param_types: [GObject.TYPE_JSOBJECT]},
    },
}, class ClipboardView extends St.BoxLayout {
    _init(daemon) {
        super._init({
            style_class: 'clipfly-view',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
            // Only reactive actors take part in event delivery; needed for
            // the key controller below.
            reactive: true,
            visible: false,
        });
        this.searchable = true;
        this.searchFirst = false;

        this._daemon = daemon;
        this._cards = new Map();
        this._query = '';
        this._matches = null;
        // A search whose answer is still on its way, and whether Enter was
        // pressed meanwhile.
        this._searching = false;
        this._activatePending = false;
        this._dirty = true;

        const titleRow = new St.BoxLayout({style_class: 'clipfly-title-row'});
        titleRow.add_child(new St.Label({
            text: 'Clipboard',
            style_class: 'clipfly-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._clearButton = new St.Button({
            label: 'Clear all',
            style_class: 'clipfly-text-button',
            can_focus: true,
        });
        this._clearButton.connect('clicked', () => this._daemon.clear());
        titleRow.add_child(this._clearButton);
        this.add_child(titleRow);

        this._list = new St.BoxLayout({
            style_class: 'clipfly-list',
            orientation: Clutter.Orientation.VERTICAL,
        });
        this._scroll = new St.ScrollView({
            style_class: 'clipfly-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            overlay_scrollbars: true,
            x_expand: true,
            y_expand: true,
            child: this._list,
        });
        this.add_child(this._scroll);

        this._emptyTitle = new St.Label({style_class: 'clipfly-empty-title'});
        this._emptyBody = new St.Label({style_class: 'clipfly-empty-body'});
        this._emptyBody.clutter_text.set({
            line_wrap: true,
            line_alignment: Pango.Alignment.CENTER,
        });
        this._empty = new St.BoxLayout({
            style_class: 'clipfly-empty',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._empty.add_child(this._emptyTitle);
        this._empty.add_child(this._emptyBody);
        this.add_child(this._empty);

        const keys = new Clutter.KeyController();
        keys.connect('key-press', () => {
            const card = global.stage.get_key_focus();
            if (!card?._item)
                return Clutter.EVENT_PROPAGATE;

            const [, symbol] = keys.get_key();
            const [, pressed, latched] = keys.get_state();
            if (symbol === Clutter.KEY_Delete)
                this._delete(card);
            else if (symbol === Clutter.KEY_p &&
                     ((pressed | latched) & Clutter.ModifierType.CONTROL_MASK))
                card._togglePin();
            else
                return Clutter.EVENT_PROPAGATE;
            return Clutter.EVENT_STOP;
        });
        this.add_action(keys);

        this._daemon.connectObject('changed', () => {
            this._dirty = true;
            if (this.mapped)
                this._rebuild();
        }, this);
    }

    /** Called when the tab is shown. */
    activate() {
        if (this._dirty)
            this._rebuild();
        this._scroll.vadjustment.value = 0;
    }

    setQuery(query) {
        this._query = query;
        this._activatePending = false;
        this._searching = query !== '';
        if (!query) {
            this._matches = null;
            this._applyFilter();
            return;
        }
        this._daemon.search(query, ids => {
            if (this._query !== query)
                return;
            this._matches = ids;
            this._searching = false;
            this._applyFilter();
            if (this._activatePending)
                this.activateFirst();
        });
    }

    // Waits for the filter to match what was typed before picking from it.
    activateFirst() {
        this._activatePending = this._searching;
        if (this._searching)
            return;
        const card = this._firstVisibleCard();
        if (card)
            this.emit('paste', card._item);
    }

    focusDefault() {
        const card = this._firstVisibleCard();
        card?.grab_key_focus();
        return card !== undefined;
    }

    _firstVisibleCard() {
        return this._list.get_children().find(card => card.visible);
    }

    _hasFocus(actor) {
        const focus = global.stage.get_key_focus();
        return focus !== null && actor.contains(focus);
    }

    _rebuild() {
        const hadFocus = this._hasFocus(this._list);

        this._list.destroy_all_children();
        this._cards.clear();
        for (const item of this._daemon.items) {
            const card = this._createCard(item);
            this._cards.set(item.id, card);
            this._list.add_child(card);
        }
        this._dirty = false;

        // Ids matching the query may have changed along with the list; until
        // the daemon answers, keep to the ones known to match.
        this._applyFilter();
        if (this._query)
            this.setQuery(this._query);
        if (hadFocus && !this.focusDefault())
            this._clearButton.grab_key_focus();
    }

    _applyFilter() {
        let shown = 0;
        for (const [id, card] of this._cards) {
            card.visible = !this._matches || this._matches.has(id);
            if (card.visible)
                shown++;
        }

        this._scroll.visible = shown > 0;
        this._empty.visible = shown === 0;
        if (shown > 0)
            return;

        if (!this._daemon.available) {
            this._emptyTitle.text = 'Clipboard service is not running';
            this._emptyBody.text = 'Install the clipflyd daemon to record your clipboard history.';
        } else if (this._query) {
            this._emptyTitle.text = 'No results';
            this._emptyBody.text = 'Nothing in your clipboard history matches.';
        } else {
            this._emptyTitle.text = 'Nothing here';
            this._emptyBody.text = 'You\'ll see your clipboard history here once you\'ve copied something.';
        }
    }

    _createCard(item) {
        const box = new St.BoxLayout({x_expand: true});
        box.add_child(item.kind === KIND_IMAGE
            ? this._createThumbnail(item)
            : this._createText(item));

        const deleteButton = this._createAction('user-trash-symbolic', 'Delete');
        const pinButton = this._createAction('view-pin-symbolic', 'Pin');
        if (item.pinned)
            pinButton.add_style_class_name('pinned');

        const actions = new St.BoxLayout({
            style_class: 'clipfly-card-actions',
            orientation: Clutter.Orientation.VERTICAL,
        });
        actions.add_child(deleteButton);
        actions.add_child(new St.Widget({y_expand: true}));
        actions.add_child(pinButton);
        box.add_child(actions);

        const card = new St.Button({
            style_class: 'clipfly-card',
            can_focus: true,
            x_expand: true,
            child: box,
        });
        card._item = item;
        card._togglePin = () => {
            this._daemon.setPinned(item, !item.pinned);
            if (item.pinned)
                pinButton.add_style_class_name('pinned');
            else
                pinButton.remove_style_class_name('pinned');
        };

        card.connect('clicked', () => this.emit('paste', item));
        deleteButton.connect('clicked', () => this._delete(card));
        pinButton.connect('clicked', card._togglePin);
        card.connect('key-focus-in',
            () => ensureActorVisibleInScrollView(this._scroll, card));
        return card;
    }

    _createText(item) {
        const label = new PreviewLabel({
            text: item.preview,
            style_class: 'clipfly-card-text',
            x_expand: true,
            y_align: Clutter.ActorAlign.START,
        });
        // Wrapping plus ellipsis cuts the text at the last line that fits.
        label.clutter_text.set({
            line_wrap: true,
            line_wrap_mode: Pango.WrapMode.WORD_CHAR,
            ellipsize: Pango.EllipsizeMode.END,
        });
        return label;
    }

    _createThumbnail(item) {
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        // Sharp on whichever monitor the flyout opens on.
        let resourceScale = 1;
        for (let i = 0; i < global.display.get_n_monitors(); i++)
            resourceScale = Math.max(resourceScale, global.display.get_monitor_scale(i));
        const fit = Math.min(1,
            THUMB_MAX_WIDTH / item.thumbW, THUMB_MAX_HEIGHT / item.thumbH);
        const width = Math.max(1, Math.round(item.thumbW * fit));
        const height = Math.max(1, Math.round(item.thumbH * fit));

        // Sized up front so the list does not jump when the texture arrives.
        const bin = new St.Bin({
            style_class: 'clipfly-card-image',
            width: width * scale,
            height: height * scale,
            x_expand: true,
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.START,
        });
        bin.child = St.TextureCache.get_default().load_file_async(
            Gio.File.new_for_path(item.thumb), width, height, scale, resourceScale);
        return bin;
    }

    _createAction(iconName, title) {
        return new St.Button({
            style_class: 'clipfly-card-action',
            accessible_name: title,
            child: new St.Icon({icon_name: iconName}),
        });
    }

    _delete(card) {
        const cards = this._list.get_children().filter(c => c.visible);
        const index = cards.indexOf(card);
        const next = cards[index + 1] ?? cards[index - 1];
        const hadFocus = this._hasFocus(card);

        this._daemon.delete(card._item);
        this._cards.delete(card._item.id);
        card.destroy();

        if (hadFocus)
            (next ?? this._clearButton).grab_key_focus();
        this._applyFilter();
    }
});
