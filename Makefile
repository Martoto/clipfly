UUID := clipfly@martoto.github.io
ZIP := $(UUID).shell-extension.zip
SOURCES := $(filter-out extension/extension.js extension/prefs.js,$(wildcard extension/*.js))

.PHONY: all zip icon data install uninstall test lint clean

all: extension/schemas/gschemas.compiled

extension/schemas/gschemas.compiled: extension/schemas/*.gschema.xml
	glib-compile-schemas --strict extension/schemas

# The zip to install, or to upload to extensions.gnome.org.
zip: all
	gnome-extensions pack extension --force --extra-source=data --extra-source=icons \
		$(addprefix --extra-source=,$(notdir $(SOURCES)))

# The icon to upload with it.
icon:
	magick -background none -density 384 extension/icons/clipfly.svg -resize 256x256 clipfly-icon.png

# Regenerates extension/data from the system's Unicode and CLDR files
# (Fedora: unicode-emoji, cldr-emoji-annotation).
data:
	tools/gen-emoji.py
	tools/gen-symbols.py

install: zip
	gnome-extensions install --force $(ZIP)

uninstall:
	-gnome-extensions uninstall $(UUID)

test: all
	tests/run.sh

lint:
	npx --yes eslint@9 extension tests

clean:
	rm -f extension/schemas/gschemas.compiled $(ZIP) clipfly-icon.png
