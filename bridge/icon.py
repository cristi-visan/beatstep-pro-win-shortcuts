"""App icon drawn with Pillow (used for the tray and for the .exe icon)."""

from __future__ import annotations


def make_icon(size: int = 64, paused: bool = False):
    from PIL import Image, ImageDraw

    s = size
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    r = max(2, s // 6)
    d.rounded_rectangle([0, 0, s - 1, s - 1], radius=r, fill=(24, 26, 31, 255))
    # 4x2 pads
    accent = (120, 120, 128, 255) if paused else (255, 138, 61, 255)
    dim = (70, 74, 84, 255)
    pad = s * 0.17
    gap = s * 0.05
    cols, rows = 4, 2
    w = (s - 2 * pad - (cols - 1) * gap) / cols
    top = s * 0.46
    h = (s - top - pad - (rows - 1) * gap) / rows
    lit = {(0, 0), (2, 0), (1, 1), (3, 1)}
    for row in range(rows):
        for col in range(cols):
            x0 = pad + col * (w + gap)
            y0 = top + row * (h + gap)
            d.rounded_rectangle([x0, y0, x0 + w, y0 + h], radius=max(1, int(w * 0.2)),
                                fill=accent if (col, row) in lit else dim)
    # 4 knobs on top
    kr = w * 0.42
    for col in range(cols):
        cx = pad + col * (w + gap) + w / 2
        cy = s * 0.27
        d.ellipse([cx - kr, cy - kr, cx + kr, cy + kr], fill=(210, 212, 218, 255))
    return img


def save_ico(path: str) -> None:
    img = make_icon(256)
    img.save(path, format="ICO", sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
