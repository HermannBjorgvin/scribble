#!/usr/bin/env python3
"""Export the approved pixel grid as a scalable SVG.

Requires Pillow. Run from any directory: python3 docs/artwork/render.py
No tracing, interpolation, fonts, linked assets or JavaScript in the SVG.
"""
from collections import defaultdict
from pathlib import Path
from PIL import Image

HERE = Path(__file__).resolve().parent


def svg(image):
    pixels = image.load()
    paths = defaultdict(list)
    for y in range(image.height):
        x = 0
        while x < image.width:
            color = pixels[x, y]
            end = x + 1
            while end < image.width and pixels[end, y] == color:
                end += 1
            paths[color].append(f'M{x} {y}h{end-x}v1H{x}z')
            x = end
    result = ['<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 240 126" shape-rendering="crispEdges" role="img" aria-labelledby="title desc">',
              '<title id="title">Scribble</title>',
              '<desc id="desc">Scribble in pixel art. A hand with exposed wiring at the wrist writes on a wax-sealed scroll with a blue quill under a starry sky.</desc>']
    for color, rows in paths.items():
        fill = '#%02x%02x%02x' % color
        result.append(f'<path fill="{fill}" d="{"".join(rows)}"/>')
    return '\n'.join([*result, '</svg>', ''])


if __name__ == '__main__':
    source = Image.open(HERE / 'scribble-native.png').convert('RGB')
    assert source.size == (240, 126)
    (HERE.parent / 'assets' / 'scribble.svg').write_text(svg(source))
