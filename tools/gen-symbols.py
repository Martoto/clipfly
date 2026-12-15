#!/usr/bin/env python3
"""Generate extension/data/symbols.json: curated Unicode symbols with their names."""

import argparse
import json
import sys
import unicodedata
from pathlib import Path


def span(first, last):
    return ''.join(map(chr, range(first, last + 1)))


def currency():
    signs = [c for c in span(0x20, 0xFFFF) if unicodedata.category(c) == 'Sc']
    # ASCII and Latin-1 first, then the Currency Symbols block, then other scripts.
    signs.sort(key=lambda c: (0 if c < '\u0100' else 1 if '\u20a0' <= c <= '\u20cf' else 2, c))
    return ''.join(signs) + 'ƒ'


GROUPS = {
    'General punctuation': (
        '¡¿§¶·«»'
        + span(0x2010, 0x2027)      # dashes, quotes, daggers, bullets, ellipsis
        + span(0x2030, 0x205E)      # per mille, primes, guillemets, interrobang, …
        + '⸘⸮⸺⸻、。〃「」『』【】〈〉《》'
    ),
    'Currency': currency(),
    'Latin': (
        ''.join(c for c in span(0xC0, 0xFF) if c not in '×÷')
        + span(0x100, 0x17F)
    ),
    'Geometric': (
        # ◽ and ◾ default to emoji presentation.
        ''.join(c for c in span(0x25A0, 0x25FF) if c not in '\u25fd\u25fe')
        + '─━│┃┌┐└┘├┤┬┴┼┏┓┗┛┣┫┳┻╋'
        + span(0x2550, 0x2573)      # double and rounded box drawing, diagonals
        + span(0x2580, 0x259F)      # block elements
    ),
    'Math': (
        '±×÷¬'
        + span(0x2200, 0x222E)
        + '∴∵∶∷∼∽' + span(0x2241, 0x2249)
        + '≠≡≢≣≤≥≪≫≮≯≰≱≺≻'
        + span(0x2282, 0x228B)      # subsets and supersets
        + '⊕⊖⊗⊘⊙⊢⊣⊤⊥⊨⋀⋁⋂⋃⋄⋅⋆⋮⋯⋰⋱⌈⌉⌊⌋ℂℕℙℚℝℤ'
        + '¼½¾' + span(0x2150, 0x215E) + '↉'
        + '⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁿⁱ'
        + span(0x2080, 0x208E)      # subscripts
    ),
    'Supplemental': (
        span(0x2190, 0x2199)
        + '↤↥↦↧↩↪↰↱↲↳↴↵↶↷↺↻⇄⇅⇆'
        + span(0x21D0, 0x21D9)      # double arrows
        + '⇠⇡⇢⇣⇤⇥⇦⇧⇨⇩⟵⟶⟷⟸⟹⟺'
        + '©®™℠℗°№℃℉℮ℓ¦¨¯´¸ªº'
        + '✓✔✗✘★☆✦✧✩✪✰✱✲✳✴❀❁❄❖'
        + '♠♣♥♦♤♧♡♢❤❥❦❧'
        + '♩♪♫♬♭♮♯'
        + '☀☁☂☃☼☽☾☎☏☐☑☒☚☛☜☝☞☟☠☮☯☹☺☻♀♂⚥'
        + span(0x2654, 0x265F)      # chess
        + span(0x2680, 0x2685)      # dice
        + '✁✂✃✄✆✉✎✏✐✑✒✝✞✠✡⌂⌘⌥⌫⏎'
    ),
    'Language': (
        span(0x391, 0x3A9) + span(0x3B1, 0x3C9)             # Greek
        + span(0x386, 0x390) + span(0x3AA, 0x3B0) + span(0x3CA, 0x3CE)
        + span(0x250, 0x2AF)                                # IPA
        + span(0x2B0, 0x2C1) + 'ˆˇˈˌːˑ' + span(0x2D8, 0x2DD)
    ),
}


def main():
    root = Path(__file__).resolve().parent.parent
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('-o', '--output', default=root / 'extension/data/symbols.json')
    args = ap.parse_args()

    seen = set()
    groups = []
    for group, chars in GROUPS.items():
        items = []
        for c in chars:
            name = unicodedata.name(c, '')
            if not name or c == '\u0387':   # unassigned; ano teleia duplicates ·
                continue
            if c in seen:
                sys.exit(f'U+{ord(c):04X} {name} is listed twice')
            seen.add(c)
            items.append([c, name.lower()])
        groups.append({'name': group, 'items': items})

    with open(args.output, 'w', encoding='utf-8') as f:
        json.dump({'groups': groups}, f, ensure_ascii=False, separators=(',', ':'))
        f.write('\n')


if __name__ == '__main__':
    main()
