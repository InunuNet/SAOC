#!/usr/bin/env python3
"""Build components/home/hero-h1-subset.generated.ts: an inline Crimson Pro subset for the home h1.

Why: on a phone the hero h1 first paints in the fallback serif on 3 lines, then re-wraps to 2 lines
when Crimson Pro arrives, which shifts the page (CLS 0.22). Painting the h1 in an inline subset
from the first frame removes the swap. Same outlines, same weight, so nothing visible changes.

What it does:
  1. reads the h1 literal from components/home/Hero.tsx (no second copy of the string);
  2. pins the variable `wght` axis to the h1 weight (300) with fontTools.varLib.instancer;
  3. subsets both shipped faces (normal, italic) to the h1 glyphs plus space and basic punctuation,
     keeping every layout feature so kerning survives;
  4. writes WOFF2, base64-encodes it, and emits the generated module.

Run (needs fonttools and brotli, in a throwaway venv, never a repo dependency):
    python3 -m venv /tmp/venv-fonttools && /tmp/venv-fonttools/bin/pip install fonttools brotli
    /tmp/venv-fonttools/bin/python3 scripts/build-crimson-hero-subset.py

The generated file is committed, so the build needs no Python. Re-run after the h1 text changes
(scripts/checks/hero-h1-subset-covers.mts fails `pnpm build` until you do).

Licence: Crimson Pro is SIL OFL 1.1 (app/fonts/crimson-pro/OFL.txt), which allows subsetting and
embedding; the notice is kept in the generated file.
"""

import base64
import html
import io
import re
import sys
from pathlib import Path

from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont
from fontTools.subset import Options, Subsetter

ROOT = Path(__file__).resolve().parent.parent
HERO_TSX = ROOT / "components/home/Hero.tsx"
FONT_DIR = ROOT / "app/fonts/crimson-pro"
OUT_TS = ROOT / "components/home/hero-h1-subset.generated.ts"

FAMILY = "Crimson Hero"
H1_WEIGHT = 300
EXTRA_CHARS = "  .,;:!?'’\"-–—"
BUDGET_BASE64_BYTES = 12 * 1024
FACES = (("normal", "CrimsonPro-latin-normal.woff2"), ("italic", "CrimsonPro-latin-italic.woff2"))
FALLBACK_STACK = "var(--serif)"

LICENCE_NOTICE = (
    "Crimson Pro, Copyright 2018 The Crimson Pro Project Authors "
    "(https://github.com/Fonthausen/CrimsonPro), SIL Open Font License 1.1 "
    "(app/fonts/crimson-pro/OFL.txt). Modified here: instanced at wght 300 and subset."
)


JSX_COMMENT = re.compile(r"\{\s*/\*[\s\S]*?\*/\s*\}|/\*[\s\S]*?\*/|(^|\s)//[^\n]*", re.M)
H1_OPEN = re.compile(r"<h1(?=[\s>])")
H1_BLOCK = re.compile(r"<h1(?=[\s>])[^>]*>([\s\S]*?)</h1>")
COLLAPSIBLE = re.compile(r"[ \t\r\n\f]+")


def read_h1_text() -> str:
    """The literal text of the hero h1 in components/home/Hero.tsx; fails if it is not a literal.

    Same rules as scripts/checks/hero-h1-text.mts: comments are stripped, exactly one <h1> must
    remain, entities are decoded, and only CSS-collapsible whitespace is collapsed (U+00A0,
    U+2009 and other Unicode spaces stay and are subset like any character)."""
    source = JSX_COMMENT.sub(r"\1", HERO_TSX.read_text(encoding="utf-8"))
    opens = len(H1_OPEN.findall(source))
    if opens != 1:
        sys.exit(f"build-crimson-hero-subset: want exactly one <h1> outside comments, found {opens}")
    match = H1_BLOCK.search(source)
    if not match:
        sys.exit(f"build-crimson-hero-subset: the <h1> in {HERO_TSX} has no closing tag")
    inner = match.group(1)
    if re.search(r"[{}]", inner):
        sys.exit("build-crimson-hero-subset: the h1 holds a JSX expression; it must be a literal")
    text = html.unescape(re.sub(r"<[^>]+>", "", inner))
    text = COLLAPSIBLE.sub(" ", text).strip(" ")
    if not text:
        sys.exit(f"build-crimson-hero-subset: empty h1 text in {HERO_TSX}")
    return text


def build_face(font_file: Path, characters: str) -> bytes:
    """Instance the variable font at H1_WEIGHT, subset it to `characters`, return WOFF2 bytes."""
    font = TTFont(font_file)
    instantiateVariableFont(font, {"wght": H1_WEIGHT}, inplace=True)
    options = Options()
    options.flavor = "woff2"
    options.layout_features = ["*"]
    options.name_IDs = [0, 1, 2, 3, 4, 5, 6, 13, 14]
    options.notdef_outline = True
    subsetter = Subsetter(options)
    subsetter.populate(text=characters)
    subsetter.subset(font)
    font.flavor = "woff2"
    buffer = io.BytesIO()
    font.save(buffer)
    return buffer.getvalue()


def font_face_rule(style: str, woff2: bytes) -> str:
    payload = base64.b64encode(woff2).decode("ascii")
    return (
        f"@font-face{{font-family:'{FAMILY}';font-style:{style};font-weight:{H1_WEIGHT};"
        f"font-display:swap;src:url(data:font/woff2;base64,{payload}) format('woff2')}}"
    )


def main() -> None:
    text = read_h1_text()
    characters = "".join(sorted(set(text + EXTRA_CHARS)))
    rules = []
    total_base64 = 0
    for style, file_name in FACES:
        woff2 = build_face(FONT_DIR / file_name, characters)
        total_base64 += len(base64.b64encode(woff2))
        rules.append(font_face_rule(style, woff2))
        print(f"{style}: {len(woff2)} bytes woff2")
    if total_base64 > BUDGET_BASE64_BYTES:
        sys.exit(f"build-crimson-hero-subset: {total_base64} base64 bytes exceeds {BUDGET_BASE64_BYTES}")
    rules.append(f".home-hero h1{{font-family:'{FAMILY}',{FALLBACK_STACK}}}")
    css = "".join(rules)
    OUT_TS.write_text(
        "// GENERATED by scripts/build-crimson-hero-subset.py. Do not edit; re-run the script.\n"
        f"// Source text: {text}\n"
        f"// {LICENCE_NOTICE}\n"
        f"export const HERO_H1_SUBSET_CSS = `{css}`;\n",
        encoding="utf-8",
    )
    print(f"wrote {OUT_TS.relative_to(ROOT)}: {total_base64} base64 bytes")


if __name__ == "__main__":
    main()
