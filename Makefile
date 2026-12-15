UUID := clipfly@martoto.github.io
PREFIX ?= $(HOME)/.local
BINDIR := $(PREFIX)/bin
SERVICEDIR := $(PREFIX)/share/dbus-1/services
EXTDIR := $(HOME)/.local/share/gnome-shell/extensions/$(UUID)
ZIP := $(UUID).shell-extension.zip
SOURCES := $(filter-out extension/extension.js extension/prefs.js,$(wildcard extension/*.js))

.PHONY: all daemon schemas zip data install uninstall test clean

all: daemon schemas

daemon:
	cargo build --release --manifest-path daemon/Cargo.toml

schemas:
	glib-compile-schemas --strict extension/schemas

zip:
	gnome-extensions pack extension --force --extra-source=data \
		$(addprefix --extra-source=,$(notdir $(SOURCES)))

# Regenerates extension/data from the system's Unicode and CLDR files
# (Fedora: unicode-emoji, cldr-emoji-annotation).
data:
	tools/gen-emoji.py
	tools/gen-symbols.py

# The daemon restarts on demand with the new binary; the history is on disk.
install: all zip
	install -Dm755 daemon/target/release/clipflyd $(BINDIR)/clipflyd
	install -d $(SERVICEDIR)
	sed 's|@BINDIR@|$(BINDIR)|' data/io.github.martoto.Clipfly.service.in \
		> $(SERVICEDIR)/io.github.martoto.Clipfly.service
	-gdbus call --session -d org.freedesktop.DBus -o /org/freedesktop/DBus \
		-m org.freedesktop.DBus.ReloadConfig >/dev/null
	-pkill -x clipflyd
	gnome-extensions install --force $(ZIP)

uninstall:
	-gnome-extensions uninstall $(UUID)
	-pkill -x clipflyd
	rm -f $(BINDIR)/clipflyd $(SERVICEDIR)/io.github.martoto.Clipfly.service

test: all
	cargo test --manifest-path daemon/Cargo.toml
	tests/run.sh

clean:
	cargo clean --manifest-path daemon/Cargo.toml
	rm -f extension/schemas/gschemas.compiled $(ZIP)
