#!/usr/bin/env python3
"""Export the approved pixel grid as scalable, theme-specific SVGs.

Requires Pillow. Run from any directory: python3 docs/artwork/render.py
No tracing, interpolation, fonts, linked assets or JavaScript in the SVGs.
"""
from collections import defaultdict
from pathlib import Path
from PIL import Image

HERE = Path(__file__).resolve().parent
NAVY = (9, 11, 54)
CREAM = (253, 236, 193)
STAR = (236, 240, 255)


def theme_pixel(rgb, x, y, theme):
    if theme == 'dark':
        return rgb
    if rgb == NAVY:
        return (248, 245, 237)  # warm paper background
    if rgb == STAR:
        return (172, 157, 137)
    if rgb == CREAM and (y < 65 or y >= 220 or x < 7 or x >= 377):
        return (49, 48, 58)  # title, frame and UI lettering; retain parchment
    if y >= 220 and rgb == (96, 236, 152):
        return (33, 144, 99)
    if y < 65 and rgb == (226, 64, 68):
        return (207, 91, 71)
    return rgb


def svg(image, theme):
    pixels = image.load()
    paths = defaultdict(list)
    for y in range(image.height):
        x = 0
        while x < image.width:
            color = theme_pixel(pixels[x, y], x, y, theme)
            end = x + 1
            while end < image.width and theme_pixel(pixels[end, y], end, y, theme) == color:
                end += 1
            paths[color].append(f'M{x} {y}h{end-x}v1H{x}z')
            x = end
    result = ['<svg xmlns="http://www.w3.org/2000/svg" width="1536" height="1024" viewBox="0 0 384 256" shape-rendering="crispEdges" role="img" aria-labelledby="title desc">',
              '<title id="title">Scribble</title>',
              '<desc id="desc">Pixel art of a hand holding a quill over parchment, with a mechanical arm beneath flaking skin. In-place editing, Agent agnostic, AI Disclosure.</desc>']
    for color, rows in paths.items():
        fill = '#%02x%02x%02x' % color
        result.append(f'<path fill="{fill}" d="{"".join(rows)}"/>')
    return '\n'.join([*result, '</svg>', ''])


if __name__ == '__main__':
    source = Image.open(HERE / 'scribble-native.png').convert('RGB')
    assert source.size == (384, 256)
    for theme in ('dark', 'light'):
        (HERE.parent / 'assets' / f'scribble-{theme}.svg').write_text(svg(source, theme))
