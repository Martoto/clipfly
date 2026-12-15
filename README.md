# Clipfly

The Windows 11 clipboard flyout, for GNOME on Wayland.

`Super`+`V` opens your clipboard history right below the text cursor. Pick an
item and it is pasted into the window you were typing in. `Super`+`.` opens the
same flyout on the emoji picker.

![Clipboard history and emoji picker](docs/screenshot.png)

## What it does

- **Clipboard history** of text and images (PNG, JPEG, WebP, BMP, GIF), newest
  first, kept across restarts.
- **Paste on select**: click an item or press `Enter`, and it lands in the
  focused window. Terminals get `Ctrl`+`Shift`+`V`.
- **Pin** items to keep them: pinned items survive *Clear all* and never count
  against the history size.
- **Emoji, kaomoji and symbols** tabs with search, skin tones and a
  recently-used tab. Picking one types it in and leaves the flyout open for
  the next.
- **Search** the full text of the history by just typing.
- Opens at the text cursor when the application reports it, otherwise at the
  pointer or in the middle of the window; can be dragged by its tab bar.
- Follows the shell's dark or light style and your accent colour.
- Entries marked as secrets by password managers are not recorded.

| Key | Action |
|---|---|
| `Super`+`V` | Open on the clipboard history, or close |
| `Super`+`.` | Open on the emoji picker |
| `↑` `↓` `←` `→`, `Tab` | Move around |
| `Enter` | Paste the focused item / the first search result |
| `Delete` | Remove the focused item |
| `Ctrl`+`P` | Pin or unpin the focused item |
| `Ctrl`+`Tab`, `Ctrl`+`Shift`+`Tab` | Next / previous tab |
| any text | Search |
| `Esc` | Clear the search, then close |

Both shortcuts and the history size can be changed in the extension's
preferences.

## Install

Needs GNOME Shell 51, `cargo`, `make` and `glib-compile-schemas`.

```sh
make install
gnome-extensions enable clipfly@martoto.github.io
```

On a first install, log out and back in before enabling: a running shell does
not notice new extensions on Wayland.

`make install` puts the daemon in `~/.local/bin`, its D-Bus service file in
`~/.local/share/dbus-1/services` and the extension in
`~/.local/share/gnome-shell/extensions`. `make uninstall` removes them; the
history itself is in `~/.local/share/clipfly`.

While enabled, Clipfly takes `Super`+`V` away from GNOME's notification list
(which keeps `Super`+`M`) and from GPaste, and `Super`+`.` from the IBus emoji
prompt. Disabling the extension gives them back.

## How it is built

Two parts, so that the compositor does as little as possible:

- **`extension/`**: the flyout itself. On GNOME/Wayland only the shell can see
  the clipboard, draw over other windows at the text cursor, and type into the
  focused window, so this part has to be a shell extension. It holds only short
  previews of the history.
- **`daemon/`** (`clipflyd`, Rust): owns the history. It stores, deduplicates,
  searches and evicts items and makes image thumbnails, so none of that I/O
  runs inside the compositor. It is started on demand over D-Bus, idles at
  about 4 MB of memory and does nothing until something is copied.

Copied images are streamed by the shell straight into a file that the daemon
picks up; their bytes never pass through the shell's JavaScript heap.

## Tests

```sh
make test
```

runs the daemon's unit tests and `tests/run.sh`, an end-to-end test: it starts
a throwaway headless GNOME Shell on a private D-Bus and private XDG
directories, loads the extension and daemon from the checkout, and drives a
GTK test client with real key presses and clicks. It never touches the session
you are logged into.

## Limits

- Text is kept as plain text; formatting is not preserved. Copied files are
  not recorded.
- There is no GIF search tab. A copied GIF is kept and pasted back as a GIF.
- Tested on GNOME Shell 51 only.

## Licence

GPL-2.0-or-later, see [LICENSE](LICENSE). The emoji and symbol data are
generated from the Unicode Character Database and CLDR, © Unicode, Inc., under
the [Unicode License](https://www.unicode.org/license.txt).
