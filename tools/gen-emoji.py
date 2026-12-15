#!/usr/bin/env python3
"""Generate extension/data/emoji.json from Unicode emoji-test.txt and CLDR annotations."""

import argparse
import itertools
import json
import re
import xml.etree.ElementTree as ET
from pathlib import Path

CLDR = Path('/usr/share/unicode/cldr/common')
VS16 = '\ufe0f'
TONES = '\U0001f3fb\U0001f3fc\U0001f3fd\U0001f3fe\U0001f3ff'
ICONS = {
    'Smileys & Emotion': '😀',
    'People & Body': '🧑',
    'Animals & Nature': '🐻',
    'Food & Drink': '🍔',
    'Travel & Places': '✈️',
    'Activities': '⚽',
    'Objects': '💡',
    'Symbols': '🔣',
    'Flags': '🏳️',
}
LINE = re.compile(r'([0-9A-F ]+?)\s*; fully-qualified\s*# \S+ E(\d+)\.(\d+) (.+)')


def parse_version(text):
    major, _, minor = text.partition('.')
    return int(major), int(minor or 0)


def load_annotations(paths):
    names, keywords = {}, {}
    for path in paths:
        for node in ET.parse(path).iter('annotation'):
            target = names if node.get('type') == 'tts' else keywords
            target[node.get('cp')] = node.text
    return names, keywords


def base_candidates(emoji):
    """The sequence without its modifiers, then with U+FE0F in place of some of them."""
    parts = re.split(f'[{TONES}]', emoji)
    for fill in itertools.product(('', VS16), repeat=len(parts) - 1):
        yield ''.join(a + b for a, b in zip(parts, fill + ('',)))


def main():
    root = Path(__file__).resolve().parent.parent
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--emoji-test', default='/usr/share/unicode/emoji/emoji-test.txt')
    ap.add_argument('--annotations', nargs='*', help='CLDR annotation XML files, later ones win')
    ap.add_argument('--max-version', type=parse_version, default=(17, 0))
    ap.add_argument('-o', '--output', default=root / 'extension/data/emoji.json')
    args = ap.parse_args()

    if args.annotations is None:
        args.annotations = [CLDR / 'annotations/en.xml']
        derived = CLDR / 'annotationsDerived/en.xml'
        if derived.exists():
            args.annotations.append(derived)
    names, keywords = load_annotations(args.annotations)

    def annotation(table, emoji):
        return table.get(emoji) or table.get(emoji.replace(VS16, ''))

    groups = []
    items = {}      # emoji -> its top-level item
    variants = []   # (emoji, tone) with one tone throughout
    skip = False
    with open(args.emoji_test, encoding='utf-8') as f:
        for line in f:
            if line.startswith('# group: '):
                name = line[9:].strip()
                skip = name == 'Component'
                if not skip:
                    groups.append({'name': name, 'icon': ICONS[name], 'items': []})
                continue
            m = LINE.match(line)
            if skip or not m or (int(m[2]), int(m[3])) > args.max_version:
                continue
            emoji = ''.join(chr(int(cp, 16)) for cp in m[1].split())
            tones = {c for c in emoji if c in TONES}
            if tones:
                if len(tones) == 1:
                    variants.append((emoji, tones.pop()))
                continue
            name = (annotation(names, emoji) or m[4]).lower()
            name_words = set(re.split(r'[\s:,]+', name))
            words = (annotation(keywords, emoji) or '').lower().replace('|', ' ').split()
            extra = dict.fromkeys(w for w in words if w not in name_words)
            item = [emoji, name, ' '.join(extra)]
            items[emoji] = item
            groups[-1]['items'].append(item)

    toned = {}
    for emoji, tone in variants:
        base = next((c for c in base_candidates(emoji) if c in items), None)
        if base:
            toned.setdefault(base, {})[tone] = emoji
    for base, by_tone in toned.items():
        if len(by_tone) == len(TONES):
            items[base].append([by_tone[t] for t in TONES])

    for group in groups:
        if not any(item[0] == group['icon'] for item in group['items']):
            raise SystemExit(f"icon {group['icon']} is not in group {group['name']}")

    with open(args.output, 'w', encoding='utf-8') as f:
        json.dump({'groups': groups}, f, ensure_ascii=False, separators=(',', ':'))
        f.write('\n')


if __name__ == '__main__':
    main()
