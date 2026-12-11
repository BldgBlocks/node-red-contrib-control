#!/usr/bin/env python3
"""Build a scrolling GIF from the three Alarm Control Center screenshots.

Each panel is shown for a few seconds, then the frames slide vertically to
the next panel (scroll transition). Output: docs/images/alarm-center.gif
"""
from PIL import Image
import os

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "docs", "images", "alarm-center.gif")

PANELS = ["alarms.png", "rules.png", "roster.png"]
HOLD_FRAMES = 12          # ~2.4s hold per panel at 20fps
SCROLL_FRAMES = 10        # ~0.5s scroll transition
FPS = 20
SCALE = 0.75              # keep the GIF lean for GitHub

images = []
for name in PANELS:
    img = Image.open(os.path.join(HERE, name)).convert("RGB")
    w = int(img.width * SCALE)
    h = int(img.height * SCALE)
    images.append(img.resize((w, h), Image.LANCZOS))

W, H = images[0].size

# Build a tall canvas of all panels stacked, then "scroll" a viewport
# window down it. Loop by scrolling back up through the stack.
stack = Image.new("RGB", (W, H * len(images)))
for i, img in enumerate(images):
    stack.paste(img, (0, i * H))

frames = []

def viewport(y):
    return stack.crop((0, int(y), W, int(y) + H))

# Down-scroll path: hold at each panel, scroll between them.
for i in range(len(images)):
    for _ in range(HOLD_FRAMES):
        frames.append(viewport(i * H).copy())
    if i < len(images) - 1:
        for f in range(1, SCROLL_FRAMES + 1):
            y = (i * H) + (H * f / (SCROLL_FRAMES + 1))
            frames.append(viewport(y).copy())

# Up-scroll path back to the top (so the loop is seamless).
for i in range(len(images) - 1, 0, -1):
    for f in range(1, SCROLL_FRAMES + 1):
        y = (i * H) - (H * f / (SCROLL_FRAMES + 1))
        frames.append(viewport(y).copy())
    for _ in range(HOLD_FRAMES):
        frames.append(viewport((i - 1) * H).copy())

frames[0].save(
    OUT,
    save_all=True,
    append_images=frames[1:],
    duration=int(1000 / FPS),
    loop=0,
    optimize=True,
)
print(f"{OUT}: {len(frames)} frames, {os.path.getsize(OUT) / 1024:.0f} KB, {W}x{H}")