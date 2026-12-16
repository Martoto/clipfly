<img src="extension/icons/clipfly.svg" alt="" width="96" align="right">

# Clipfly

The Windows 11 clipboard flyout, for GNOME on Wayland.

A shortcut of your choice (`Super`+`V`, say) opens your clipboard history
right below the text cursor. Pick an item and it is pasted into the window you
were typing in. `Super`+`.` opens the same flyout on the emoji picker.

![Clipboard history and emoji picker](docs/screenshot.png)

## What it does

- **Clipboard history** of text, formatted text, images (PNG, JPEG, WebP,
  BMP, GIF) and copied files, newest first, kept across restarts.
- **Paste on select**: click an item or press `Enter`, and it lands in the
  focused window. Terminals get `Ctrl`+`Shift`+`V`.
- **Formatting is kept**: text copied with formatting (bold, links, lists,
  tables, ...) is pasted with it. `Shift`+`Enter`, `Shift`+click or the card's
  plain-text button pastes it as plain text instead.
- **Copied files** are pasted as files into file managers and other
  applications, and as their paths into terminals or with `Shift`.
- **Pin** items to keep them: pinned items survive *Clear all* and never count
  against the history size.
- **Emoji, kaomoji and symbols** tabs with search, skin tones and a
  recently-used tab. Picking one types it in and leaves the flyout open for
  the next.
- **Search** the full text of the history, and the names of copied files, by
  just typing.
- Opens at the text cursor when the application reports it, otherwise at the
  pointer or in the middle of the window; can be dragged by its tab bar.
- Follows the shell's dark or light style and your accent colour, and its
  animations follow GNOME's *Reduce animation* setting.
- Entries marked as secrets by password managers are not recorded.

| Key | Action |
|---|---|
| your shortcut | Open on the clipboard history, or close |
| `Super`+`.` | Open on the emoji picker |
| `↑` `↓` `←` `→`, `Tab` | Move around |
| `Enter` | Paste the focused item / the first search result |
| `Shift`+`Enter` | Paste it as plain text |
| `Delete` | Remove the focused item |
| `Ctrl`+`P` | Pin or unpin the focused item |
| `Ctrl`+`Tab`, `Ctrl`+`Shift`+`Tab` | Next / previous tab |
| any text | Search |
| `Esc` | Clear the search, then close |

The clipboard history has no shortcut until you choose one in the extension's
preferences, as extensions.gnome.org requires; a notification says so the
first time. The emoji shortcut and the history size are set there too.

While enabled, Clipfly takes its shortcuts away from GNOME's notification list
(which keeps `Super`+`M`) and GPaste if they use the same ones, and `Super`+`.`
from the IBus emoji prompt. Disabling the extension gives them back.

## Privacy

Clipfly reads everything you copy, except what password managers mark as
secret, and keeps it in `~/.local/share/clipfly` until it falls out of the
history or you delete it. Nothing is sent anywhere.

## Install

Needs GNOME Shell 51, `make` and `glib-compile-schemas`.

```sh
make install
gnome-extensions enable clipfly@martoto.github.io
```

On a first install, log out and back in before enabling: a running shell does
not notice new extensions on Wayland. `make zip` builds the zip that is
uploaded to extensions.gnome.org, `make icon` the PNG icon that goes with it.

## How it works

It is a GNOME Shell extension and nothing else: on GNOME/Wayland only the shell
can see the clipboard, draw over other windows at the text cursor and type into
the focused window.

- When the clipboard changes, the formats worth keeping are read straight into
  native buffers, not JavaScript strings: the text, its HTML when that carries
  formatting, the list of copied files, or else one image.
- Each format is written to its own file; images also get a small thumbnail,
  which GdkPixbuf decodes and scales in its worker threads. Items are
  deduplicated by a hash of their contents.
- All file access is asynchronous, so the compositor never waits on the disk.

The shell can put a single format on the clipboard, where the application that
copied offered several. So Clipfly picks one per paste: HTML for formatted
text, except in terminals and plain-text editors, which get plain text; the
GNOME file format for file managers and a URI list elsewhere.

## Tests

```sh
make test   # end-to-end test
make lint   # ESLint, through npx
```

`tests/run.sh` starts a throwaway headless GNOME Shell on a private D-Bus and
private XDG directories, loads the extension from the checkout, and drives a
GTK test client with real key presses and clicks. It never touches the session
you are logged into.

## Limits

- A paste offers one format, as above: pasting formatted text into a plain
  text field outside the editors Clipfly knows gives nothing; use
  `Shift`+`Enter` there.
- There is no GIF search tab. A copied GIF is kept and pasted back as a GIF.
- Tested on GNOME Shell 51 only.

## Licence

GPL-2.0-or-later, see [LICENSE](LICENSE). The emoji and symbol data are
generated from the Unicode Character Database and CLDR, © Unicode, Inc., under
the [Unicode License](https://www.unicode.org/license.txt).
