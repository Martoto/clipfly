// Evaluated once in the test shell (tests/in-sandbox.sh eval "$(cat tests/helpers.js)").
// Defines `T`, the driver used by the test scripts.
const {Clutter, GLib} = imports.gi;
const seat = global.stage.context.get_backend().get_default_seat();
const keyboard = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
const pointer = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
const now = () => GLib.get_monotonic_time();

globalThis.T = {
    get ext() {
        return Main.extensionManager.lookup('clipfly@martoto.github.io').stateObj;
    },
    get flyout() {
        return this.ext._flyout;
    },
    // T.tap('Super_L', 'v') presses the keys in order and releases them in reverse.
    tap(...names) {
        const keys = names.map(name => Clutter[`KEY_${name}`]);
        for (const key of keys)
            keyboard.notify_keyval(now(), key, Clutter.KeyState.PRESSED);
        for (const key of keys.reverse())
            keyboard.notify_keyval(now(), key, Clutter.KeyState.RELEASED);
    },
    move(x, y) {
        pointer.notify_absolute_motion(now(), x, y);
    },
    // Moves, presses and releases a few frames apart, as a hand would: the
    // shell picks the actor under the pointer only once the motion is handled.
    click(x, y) {
        this.move(x, y);
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
            pointer.notify_button(now(), Clutter.BUTTON_PRIMARY, Clutter.ButtonState.PRESSED);
            return GLib.SOURCE_REMOVE;
        });
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
            pointer.notify_button(now(), Clutter.BUTTON_PRIMARY, Clutter.ButtonState.RELEASED);
            return GLib.SOURCE_REMOVE;
        });
    },
    // Presses at the first point, moves to the second in steps, releases.
    drag(x1, y1, x2, y2) {
        const steps = 8;
        this.move(x1, y1);
        const at = (delay, action) => GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            action();
            return GLib.SOURCE_REMOVE;
        });
        at(50, () => pointer.notify_button(now(), Clutter.BUTTON_PRIMARY, Clutter.ButtonState.PRESSED));
        for (let i = 1; i <= steps; i++) {
            at(50 + 30 * i, () => this.move(
                x1 + (x2 - x1) * i / steps, y1 + (y2 - y1) * i / steps));
        }
        at(80 + 30 * steps, () => pointer.notify_button(now(), Clutter.BUTTON_PRIMARY, Clutter.ButtonState.RELEASED));
    },
    // The mapped actors with the style class under `root`.
    find(styleClass, root = this.flyout) {
        const found = [];
        const visit = actor => {
            if (actor.has_style_class_name?.(styleClass) && actor.mapped)
                found.push(actor);
            actor.get_children().forEach(visit);
        };
        visit(root);
        return found;
    },
    // Centre of the index-th actor with the style class, in stage coordinates.
    centre(styleClass, index = 0) {
        const extents = this.find(styleClass)[index].get_transformed_extents();
        return [Math.round(extents.origin.x + extents.size.width / 2),
            Math.round(extents.origin.y + extents.size.height / 2)];
    },
    state() {
        const flyout = this.flyout;
        const focus = global.stage.get_key_focus();
        return JSON.stringify({
            visible: flyout.visible,
            tab: flyout._tab,
            position: [flyout.x, flyout.y],
            mode: Main.actionMode,
            focus: focus ? `${focus.constructor.name}.${focus.style_class ?? ''}` : null,
            cards: this.ext._store.items.map(item => [item.pinned ? 'pin' : '', item.preview || item.formats[0].mime]),
        });
    },
};
// A fresh profile starts in the overview, which would swallow typed keys.
Main.overview.hide();
global.stage.set_key_focus(null);
// The first motion of a new virtual pointer lands on a screen edge: spend it.
T.move(640, 400);
GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
    T.move(640, 400);
    return GLib.SOURCE_REMOVE;
});
'ready';
