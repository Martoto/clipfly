import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {ensureActorVisibleInScrollView} from 'resource:///org/gnome/shell/misc/animationUtils.js';

import {Kind} from './store.js';

// Largest size an image preview is shown at, in logical pixels.
const THUMB_MAX_WIDTH = 284;
const THUMB_MAX_HEIGHT = 140;

// Cards slide in one after the other when the flyout opens.
const CASCADE_CARDS = 8;
const CASCADE_STEP_MS = 30;
const CASCADE_MS = 260;
const CASCADE_OFFSET = 18;
const PRESS_SCALE = 0.97;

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

/** Whether Shift was held for the event being handled: paste as plain text. */
function plainRequested() {
    const event = Clutter.get_current_event();
    const modifiers = event ? event.get_state() : global.get_pointer()[2];
    return (modifiers & Clutter.ModifierType.SHIFT_MASK) !== 0;
}

/** The clipboard history tab: one card per item, newest first. */
export const ClipboardView = GObject.registerClass({
    Signals: {
        // The item, and whether to paste it as plain text.
        'paste': {param_types: [GObject.TYPE_JSOBJECT, GObject.TYPE_BOOLEAN]},
    },
}, class ClipboardView extends St.BoxLayout {
    _init(store) {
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

        this._store = store;
        this._cards = new Map();
        this._query = '';
        this._matches = null;
        // A search whose answer is still on its way, and whether Enter was
        // pressed meanwhile (with Shift: plain text).
        this._searching = false;
        this._activatePending = null;
        this._dirty = true;
        // Cancels file lookups of the cards when they are rebuilt.
        this._cardsCancellable = new Gio.Cancellable();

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
        this._clearButton.connect('clicked', () => this._store.clear());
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
        this._emptyIcon = new St.Icon({
            style_class: 'clipfly-empty-icon',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._empty.add_child(this._emptyIcon);
        this._empty.add_child(this._emptyTitle);
        this._empty.add_child(this._emptyBody);
        this.add_child(this._empty);

        const keys = new Clutter.KeyController();
        keys.connect('key-press', () => {
            const card = global.stage.get_key_focus();
            if (!this._cards.has(card?._item?.id))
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

        this._store.connectObject('changed', () => {
            this._dirty = true;
            if (this.mapped)
                this._rebuild();
        }, this);
        this.connect('destroy', () => this._cardsCancellable.cancel());
    }

    /** Called when the tab is shown. */
    activate() {
        if (this._dirty)
            this._rebuild();
        this._scroll.vadjustment.value = 0;
    }

    /** Slides the first cards in, one after the other. */
    animateIn() {
        this._visibleCards().slice(0, CASCADE_CARDS).forEach((card, i) => {
            card.set({opacity: 0, translation_y: CASCADE_OFFSET});
            card.ease({
                opacity: 255,
                translation_y: 0,
                delay: i * CASCADE_STEP_MS,
                duration: CASCADE_MS,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        });
    }

    setQuery(query) {
        this._query = query;
        this._activatePending = null;
        this._searching = query !== '';
        if (!query) {
            this._matches = null;
            this._applyFilter();
            return;
        }
        this._store.search(query).then(ids => {
            if (this._query !== query)
                return;
            this._matches = ids;
            this._searching = false;
            this._applyFilter();
            if (this._activatePending !== null)
                this.activateFirst(this._activatePending);
        }).catch(e => {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                console.error(`Clipfly: search failed: ${e.message}`);
        });
    }

    // Waits for the filter to match what was typed before picking from it.
    activateFirst(plain = plainRequested()) {
        this._activatePending = this._searching ? plain : null;
        if (this._searching)
            return;
        const [card] = this._visibleCards();
        if (card)
            this.emit('paste', card._item, plain);
    }

    focusDefault() {
        const [card] = this._visibleCards();
        card?.grab_key_focus();
        return card !== undefined;
    }

    _visibleCards() {
        return this._list.get_children().filter(card => card.visible && !card._removed);
    }

    _hasFocus(actor) {
        const focus = global.stage.get_key_focus();
        return focus !== null && actor.contains(focus);
    }

    _rebuild() {
        const hadFocus = this._hasFocus(this._list);

        this._cardsCancellable.cancel();
        this._cardsCancellable = new Gio.Cancellable();
        this._list.destroy_all_children();
        this._cards.clear();
        for (const item of this._store.items) {
            const card = this._createCard(item);
            this._cards.set(item.id, card);
            this._list.add_child(card);
        }
        this._dirty = false;

        // Ids matching the query may have changed along with the list; until
        // the search answers, keep to the ones known to match.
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

        if (this._query) {
            this._emptyIcon.icon_name = 'edit-find-symbolic';
            this._emptyTitle.text = 'No results';
            this._emptyBody.text = 'Nothing in your clipboard history matches.';
        } else {
            this._emptyIcon.icon_name = 'edit-paste-symbolic';
            this._emptyTitle.text = 'Nothing here';
            this._emptyBody.text = 'You\'ll see your clipboard history here once you\'ve copied something.';
        }
    }

    _createCard(item) {
        const formatted = this._store.isFormatted(item);
        const box = new St.BoxLayout({x_expand: true});
        if (item.kind === Kind.IMAGE)
            box.add_child(this._createImage(item));
        else if (item.kind === Kind.FILES)
            box.add_child(this._createFiles(item));
        else
            box.add_child(this._createText(item, formatted));

        const actions = new St.BoxLayout({
            style_class: 'clipfly-card-actions',
            orientation: Clutter.Orientation.VERTICAL,
        });
        const deleteButton = this._createAction('user-trash-symbolic', 'Delete');
        actions.add_child(deleteButton);
        actions.add_child(new St.Widget({y_expand: true}));
        if (formatted) {
            const plainButton = this._createAction('format-text-plaintext-symbolic', 'Paste as plain text');
            plainButton.connect('clicked', () => this.emit('paste', item, true));
            actions.add_child(plainButton);
        }
        const pinButton = this._createAction('view-pin-symbolic', 'Pin');
        if (item.pinned)
            pinButton.add_style_class_name('pinned');
        actions.add_child(pinButton);
        box.add_child(actions);

        const card = new St.Button({
            style_class: 'clipfly-card',
            can_focus: true,
            x_expand: true,
            child: box,
        });
        card.set_pivot_point(0.5, 0.5);
        card._item = item;
        card._togglePin = () => {
            this._store.setPinned(item, !item.pinned);
            if (item.pinned)
                pinButton.add_style_class_name('pinned');
            else
                pinButton.remove_style_class_name('pinned');
            bounce(pinButton.child);
        };

        card.connect('clicked', () => this.emit('paste', item, plainRequested()));
        card.connect('notify::pressed', () => card.ease({
            scale_x: card.pressed ? PRESS_SCALE : 1,
            scale_y: card.pressed ? PRESS_SCALE : 1,
            duration: 120,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        }));
        deleteButton.connect('clicked', () => this._delete(card));
        pinButton.connect('clicked', card._togglePin);
        card.connect('key-focus-in',
            () => ensureActorVisibleInScrollView(this._scroll, card));
        return card;
    }

    _createText(item, formatted) {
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
        if (!formatted)
            return label;

        const box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        box.add_child(label);
        box.add_child(this._createBadge('format-text-rich-symbolic', 'Formatted text'));
        return box;
    }

    _createImage(item) {
        if (!item.thumb_w)
            return this._createBadge('image-x-generic-symbolic', item.formats[0].mime);

        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        // Sharp on whichever monitor the flyout opens on.
        let resourceScale = 1;
        for (let i = 0; i < global.display.get_n_monitors(); i++)
            resourceScale = Math.max(resourceScale, global.display.get_monitor_scale(i));
        const fit = Math.min(1,
            THUMB_MAX_WIDTH / item.thumb_w, THUMB_MAX_HEIGHT / item.thumb_h);
        const width = Math.max(1, Math.round(item.thumb_w * fit));
        const height = Math.max(1, Math.round(item.thumb_h * fit));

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
            this._store.thumbnail(item), width, height, scale, resourceScale);
        return bin;
    }

    _createFiles(item) {
        const [path] = item.preview.split('\n');
        const name = GLib.path_get_basename(path);
        const folder = GLib.path_get_dirname(path);
        const home = GLib.get_home_dir();
        const where = folder === home || folder.startsWith(`${home}/`)
            ? `~${folder.slice(home.length)}` : folder;

        const [type] = Gio.content_type_guess(name, null);
        const icon = new St.Icon({
            style_class: 'clipfly-file-icon',
            gicon: Gio.content_type_get_icon(type),
            y_align: Clutter.ActorAlign.START,
        });
        // The guess from the name cannot tell folders; the file itself can,
        // if it is still there.
        Gio.File.new_for_path(path).query_info_async('standard::icon',
            Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, this._cardsCancellable)
            .then(info => (icon.gicon = info.get_icon()))
            .catch(() => {});

        const text = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const title = new St.Label({text: name, style_class: 'clipfly-file-name'});
        title.clutter_text.ellipsize = Pango.EllipsizeMode.MIDDLE;
        text.add_child(title);
        const detail = new St.Label({
            text: item.files > 1 ? `and ${item.files - 1} more in ${where}` : where,
            style_class: 'clipfly-file-detail',
        });
        detail.clutter_text.ellipsize = Pango.EllipsizeMode.START;
        text.add_child(detail);

        const box = new St.BoxLayout({style_class: 'clipfly-files', x_expand: true});
        box.add_child(icon);
        box.add_child(text);
        return box;
    }

    _createBadge(iconName, text) {
        const badge = new St.BoxLayout({style_class: 'clipfly-badge', x_expand: true});
        badge.add_child(new St.Icon({icon_name: iconName}));
        badge.add_child(new St.Label({text, y_align: Clutter.ActorAlign.CENTER}));
        return badge;
    }

    _createAction(iconName, title) {
        const icon = new St.Icon({icon_name: iconName});
        icon.set_pivot_point(0.5, 0.5);
        return new St.Button({
            style_class: 'clipfly-card-action',
            accessible_name: title,
            child: icon,
        });
    }

    // The card shrinks away, then the ones below close the gap.
    _delete(card) {
        const cards = this._visibleCards();
        const index = cards.indexOf(card);
        const next = cards[index + 1] ?? cards[index - 1];
        const hadFocus = this._hasFocus(card);

        this._store.delete(card._item);
        this._cards.delete(card._item.id);
        card._removed = true;
        card.reactive = false;
        card.can_focus = false;

        if (hadFocus)
            (next ?? this._clearButton).grab_key_focus();
        this._applyFilter();

        card.ease({
            opacity: 0,
            scale_x: 0.9,
            scale_y: 0.9,
            duration: 140,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onComplete: () => card.ease({
                height: 0,
                duration: 160,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => card.destroy(),
            }),
        });
    }
});

function bounce(actor) {
    actor.set({scale_x: 1.5, scale_y: 1.5});
    actor.ease({
        scale_x: 1,
        scale_y: 1,
        duration: 300,
        mode: Clutter.AnimationMode.EASE_OUT_BACK,
    });
}
