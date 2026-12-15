import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {ensureActorVisibleInScrollView} from 'resource:///org/gnome/shell/misc/animationUtils.js';

const COLUMNS = 8;
// Cells created per main loop iteration, so a large group never stalls a frame.
const FILL_CHUNK = 120;
const SEARCH_LIMIT = 96;
const RECENT_LIMIT = 24;

// `key` prefixes the entries of the `recent` setting.
const KINDS = {
    emoji: {key: 'e', cellClass: 'clipfly-emoji', grid: true, searchable: true},
    kaomoji: {key: 'k', cellClass: 'clipfly-kaomoji', grid: false, searchable: false},
    symbols: {key: 's', cellClass: 'clipfly-symbol', grid: true, searchable: true},
};

// Category strip glyphs for the groups whose data carries no icon.
const GROUP_ICONS = {
    'General punctuation': '‽',
    'Currency': '€',
    'Latin': 'Ç',
    'Geometric': '◆',
    'Math': '∞',
    'Supplemental': '©',
    'Language': 'Ω',
    'Classic': ':-)',
    'Happy': '^_^',
    'Greeting': 'o/',
    'Acting cute': '>ω<',
    'Sad': 'T_T',
    'Angry': '>:(',
    'Surprised': 'O_O',
    'Shrug & table flip': '¯\\_',
};

const TONE_ICONS = ['✋', '✋🏻', '✋🏼', '✋🏽', '✋🏾', '✋🏿'];

/** Loads and caches the JSON data sets shipped in the extension's data dir. */
export class PickerData {
    constructor(dir) {
        this._dir = dir;
        this._cache = new Map();
        this._cancellable = new Gio.Cancellable();
    }

    destroy() {
        this._cancellable.cancel();
    }

    /** Calls back with the groups of `emoji`, `kaomoji` or `symbols`. */
    load(name, onGroups) {
        const cached = this._cache.get(name);
        if (cached) {
            onGroups(cached);
            return;
        }
        this._dir.get_child(`${name}.json`).load_contents_async(this._cancellable, (file, result) => {
            let groups;
            try {
                const [, contents] = file.load_contents_finish(result);
                ({groups} = JSON.parse(new TextDecoder().decode(contents)));
            } catch (e) {
                if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    console.error(`Clipfly: cannot load ${name}.json: ${e.message}`);
                return;
            }
            this._cache.set(name, groups);
            onGroups(groups);
        });
    }
}

function recentOf(settings, kind) {
    const {key} = KINDS[kind];
    return settings.get_strv('recent')
        .filter(entry => entry.startsWith(key))
        .map(entry => entry.slice(1));
}

function addRecent(settings, kind, text) {
    const {key} = KINDS[kind];
    const entry = key + text;
    let count = 0;
    const entries = [entry, ...settings.get_strv('recent').filter(e => e !== entry)]
        .filter(e => !e.startsWith(key) || count++ < RECENT_LIMIT);
    settings.set_strv('recent', entries);
}

// An item is a kaomoji string, or [text, name, keywords?, tones?].
function textOf(item, tone = 0) {
    if (typeof item === 'string')
        return item;
    return tone && item[3] ? item[3][tone - 1] : item[0];
}

// Items whose name or keywords contain every word of the lower-case query,
// those whose name has a word starting with the first one ranked first.
function search(groups, query) {
    const terms = query.split(/\s+/).filter(Boolean);
    const strong = [];
    const weak = [];
    for (const group of groups) {
        for (const item of group.items) {
            const name = item[1];
            const haystack = item[2] ? `${name} ${item[2]}` : name;
            if (!terms.every(term => haystack.includes(term)))
                continue;
            if (name.startsWith(terms[0]) || name.includes(` ${terms[0]}`))
                strong.push(item);
            else
                weak.push(item);
        }
    }
    return strong.concat(weak).slice(0, SEARCH_LIMIT);
}

/** Scrollable sections of pickable cells, filled incrementally. */
const GridView = GObject.registerClass({
    Signals: {
        'insert': {param_types: [GObject.TYPE_STRING]},
        'reset-search': {},
    },
}, class GridView extends St.BoxLayout {
    _init(data, settings) {
        super._init({
            style_class: 'clipfly-view',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
            visible: false,
        });
        this.searchFirst = true;

        this._data = data;
        this._settings = settings;
        this._queue = [];
        this._fillId = 0;
        this._firstCell = null;
        this._focusWhenFilled = false;
        this._spacing = 2 * St.ThemeContext.get_for_stage(global.stage).scale_factor;

        this._body = new St.BoxLayout({
            style_class: 'clipfly-picker-body',
            orientation: Clutter.Orientation.VERTICAL,
        });
        this._scroll = new St.ScrollView({
            style_class: 'clipfly-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            overlay_scrollbars: true,
            x_expand: true,
            y_expand: true,
            child: this._body,
        });
        this.add_child(this._scroll);

        this.connect('destroy', () => this._cancelFill());
        this.connect('hide', () => (this._focusWhenFilled = false));
    }

    activateFirst() {
        this._firstCell?.emit('clicked', 0);
    }

    // The cells may still be loading: then the first one takes the focus
    // as soon as it exists.
    focusDefault() {
        this._focusWhenFilled = this._firstCell === null;
        this._firstCell?.grab_key_focus();
        return this._firstCell !== null;
    }

    _reset() {
        this._cancelFill();
        this._queue = [];
        this._firstCell = null;
        this._body.destroy_all_children();
        this._scroll.vadjustment.value = 0;
    }

    _addNote(text) {
        this._body.add_child(new St.Label({text, style_class: 'clipfly-section-title'}));
    }

    _addSection(title, kind, texts) {
        if (title)
            this._addNote(title);

        let layout;
        if (KINDS[kind].grid) {
            layout = new Clutter.GridLayout({
                column_spacing: this._spacing,
                row_spacing: this._spacing,
            });
        } else {
            layout = new Clutter.FlowLayout({
                orientation: Clutter.Orientation.HORIZONTAL,
                column_spacing: 3 * this._spacing,
                row_spacing: 3 * this._spacing,
            });
        }
        const container = new St.Widget({layout_manager: layout, x_expand: true});
        this._body.add_child(container);
        this._queue.push({kind, texts, container, layout, next: 0});
    }

    // Creates the queued cells, the first chunk now and the rest when idle.
    _fill() {
        let budget = FILL_CHUNK;
        while (budget > 0 && this._queue.length) {
            const job = this._queue[0];
            const end = Math.min(job.texts.length, job.next + budget);
            budget -= end - job.next;
            for (; job.next < end; job.next++) {
                const cell = this._createCell(job.kind, job.texts[job.next]);
                if (KINDS[job.kind].grid) {
                    job.layout.attach(cell,
                        job.next % COLUMNS, Math.floor(job.next / COLUMNS), 1, 1);
                } else {
                    job.container.add_child(cell);
                }
                this._firstCell ??= cell;
            }
            if (job.next === job.texts.length)
                this._queue.shift();
        }

        if (this._focusWhenFilled && this._firstCell) {
            this._focusWhenFilled = false;
            this._firstCell.grab_key_focus();
        }

        if (this._queue.length) {
            this._fillId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                this._fillId = 0;
                this._fill();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _cancelFill() {
        if (this._fillId)
            GLib.source_remove(this._fillId);
        this._fillId = 0;
    }

    _createCell(kind, text) {
        const cell = new St.Button({
            label: text,
            style_class: KINDS[kind].cellClass,
            can_focus: true,
        });
        cell.connect('clicked', () => {
            addRecent(this._settings, kind, text);
            this.emit('insert', text);
        });
        cell.connect('key-focus-in',
            () => ensureActorVisibleInScrollView(this._scroll, cell));
        return cell;
    }
});

/** One data set (emoji, kaomoji or symbols) with a category strip below. */
export const PickerView = GObject.registerClass(
class PickerView extends GridView {
    _init(kind, data, settings) {
        super._init(data, settings);
        this.searchable = KINDS[kind].searchable;

        this._kind = kind;
        this._groups = null;
        this._loading = false;
        this._group = 0;
        this._query = '';
        this._rendered = null;

        this._strip = new St.Widget({
            style_class: 'clipfly-strip',
            layout_manager: new Clutter.FlowLayout({
                orientation: Clutter.Orientation.HORIZONTAL,
                column_spacing: this._spacing,
                row_spacing: this._spacing,
            }),
            x_expand: true,
        });
        this.add_child(this._strip);
    }

    /** Called when the tab is shown. */
    activate() {
        if (this._groups) {
            this._render();
            return;
        }
        if (this._loading)
            return;
        this._loading = true;
        this._data.load(this._kind, groups => {
            this._groups = groups;
            this._buildStrip();
            this._render();
        });
    }

    setQuery(query) {
        this._query = query.toLowerCase();
        if (this._groups)
            this._render();
    }

    _buildStrip() {
        this._chips = this._groups.map((group, index) => {
            const chip = new St.Button({
                label: group.icon ?? GROUP_ICONS[group.name] ?? group.name,
                style_class: 'clipfly-chip',
                can_focus: true,
                accessible_name: group.name,
            });
            chip.connect('clicked', () => {
                this._group = index;
                if (this._query)
                    this.emit('reset-search');
                this._render();
            });
            this._strip.add_child(chip);
            return chip;
        });

        if (this._kind !== 'emoji')
            return;
        this._toneChip = new St.Button({
            style_class: 'clipfly-chip',
            can_focus: true,
            accessible_name: 'Skin tone',
        });
        this._toneChip.connect('clicked', () => {
            const tone = (this._settings.get_uint('skin-tone') + 1) % TONE_ICONS.length;
            this._settings.set_uint('skin-tone', tone);
            this._render();
        });
        this._strip.add_child(this._toneChip);
    }

    _render() {
        const tone = this._kind === 'emoji' ? this._settings.get_uint('skin-tone') : 0;
        const recent = this._kind === 'emoji' && this._group === 0 && !this._query
            ? recentOf(this._settings, 'emoji').slice(0, 2 * COLUMNS) : [];

        // Rebuilding drops keyboard focus and scroll position: only do it
        // when what is shown actually changes.
        const state = JSON.stringify([this._group, this._query, tone, recent]);
        if (state === this._rendered)
            return;
        this._rendered = state;

        this._chips.forEach((chip, index) => {
            if (index === this._group && !this._query)
                chip.add_style_class_name('selected');
            else
                chip.remove_style_class_name('selected');
        });
        if (this._toneChip)
            this._toneChip.label = TONE_ICONS[tone];

        this._reset();
        if (this._query) {
            const found = search(this._groups, this._query);
            if (found.length)
                this._addSection(null, this._kind, found.map(item => textOf(item, tone)));
            else
                this._addNote('No results');
        } else {
            if (recent.length)
                this._addSection('Recently used', this._kind, recent);
            const group = this._groups[this._group];
            this._addSection(group.name, this._kind, group.items.map(item => textOf(item, tone)));
        }
        this._fill();
    }
});

/** The first tab: recently picked emoji, kaomoji and symbols; search finds emoji. */
export const RecentsView = GObject.registerClass(
class RecentsView extends GridView {
    _init(data, settings) {
        super._init(data, settings);
        this.searchable = true;

        this._groups = {};
        this._loaded = false;
        this._query = '';
        this._rendered = null;
    }

    /** Called when the tab is shown. */
    activate() {
        const kinds = Object.keys(KINDS);
        let pending = kinds.length;
        for (const kind of kinds) {
            this._data.load(kind, groups => {
                this._groups[kind] = groups;
                if (--pending > 0)
                    return;
                this._loaded = true;
                this._render();
            });
        }
    }

    setQuery(query) {
        this._query = query.toLowerCase();
        if (this._loaded)
            this._render();
    }

    _render() {
        const tone = this._settings.get_uint('skin-tone');
        const sections = [
            ['Emoji', 'emoji', 2 * COLUMNS],
            ['Kaomoji', 'kaomoji', 6],
            ['Symbols', 'symbols', 2 * COLUMNS],
        ].map(([title, kind, count]) => {
            // Nothing picked yet: suggest the start of the first group.
            let texts = recentOf(this._settings, kind);
            if (!texts.length)
                texts = this._groups[kind][0].items.map(item => textOf(item, tone));
            return [title, kind, texts.slice(0, count)];
        });

        const state = JSON.stringify([this._query, tone, sections]);
        if (state === this._rendered)
            return;
        this._rendered = state;

        this._reset();
        if (this._query) {
            const found = search(this._groups.emoji, this._query);
            if (found.length)
                this._addSection(null, 'emoji', found.map(item => textOf(item, tone)));
            else
                this._addNote('No results');
        } else {
            for (const section of sections)
                this._addSection(...section);
        }
        this._fill();
    }
});
