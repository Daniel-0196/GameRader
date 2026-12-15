"""Select three temporal samples on the observer host. No file or network I/O.

Use only the presence of an isolated tutorial hand and chronological order.
The detector's pair, direction and the old grid are never inputs. All three
decoded frames still require the normal privacy preflight before inference.
"""
from pathlib import Path
import os
import struct
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cv2 as cv
import numpy as np
from animated_merge import read_movie


def location(frame):
    if frame.shape != (1280, 720, 3):
        raise ValueError()
    mask = cv.inRange(frame[256:1040], (195, 195, 195), (255, 255, 255))
    try:
        mask = cv.morphologyEx(mask, cv.MORPH_CLOSE, np.ones((3, 3), np.uint8))
        _, _, stats, _ = cv.connectedComponentsWithStats(mask)
        candidates = [(int(x), int(y)) for x, y, w, h, area in stats[1:]
                      if 58 <= w <= 108 and 58 <= h <= 108 and 2350 <= area <= 6400
                      and .78 <= w / h <= 1.28 and x > 1 and y > 1 and x+w < 719 and y+h < 783]
        return candidates[0] if len(candidates) == 1 else None
    finally:
        mask.fill(0)


def moments(positions):
    # Treat gaps, large jumps, and resets as separate strokes. Never sort
    # images by screen coordinates, which would encode a direction.
    groups = []
    for i, p in enumerate(positions):
        if p is None:
            continue
        if (not groups or i - groups[-1][-1] > 3 or
                max(abs(p[k] - positions[groups[-1][-1]][k]) for k in (0, 1)) > 34):
            groups.append([])
        groups[-1].append(i)
    found = []
    for group in groups:
        if len(group) < 5:
            continue
        start, end = positions[group[0]], positions[group[-1]]
        span = np.hypot(end[0]-start[0], end[1]-start[1])
        if not 48 <= span <= 145:
            continue
        middle = min(group[1:-1], key=lambda i: sum(
            (2*positions[i][k]-start[k]-end[k])**2 for k in (0, 1)))
        if any(np.hypot(positions[middle][0]-p[0], positions[middle][1]-p[1]) < span*.20
               for p in (start, end)):
            continue
        found.append((span, (group[0], middle, group[-1])))
    if not found:
        raise ValueError()
    return max(found, key=lambda p: p[0])[1]


def extract(video, decode=read_movie, locate=location):
    positions = [locate(f) for f in decode(video)]
    if not 40 <= len(positions) <= 360:
        raise ValueError()
    indices = moments(positions)
    images = []
    try:
        for i, frame in enumerate(decode(video)):
            if i in indices:
                ok, png = cv.imencode('.png', frame)
                if not ok:
                    raise ValueError()
                images.append(png)
                if len(images) == 3:
                    break
        if len(images) != 3:
            raise ValueError()
        return images
    except Exception:
        for a in images:
            a.fill(0)
        raise


if __name__ == '__main__':
    images = []
    try:
        if os.geteuid() == 0 or sys.stdout.isatty() or len(sys.argv) != 1:
            raise ValueError()
        cv.setNumThreads(1)
        clip = sys.stdin.buffer.read(4*1024*1024+1)
        if not 4 <= len(clip) <= 4*1024*1024:
            raise ValueError()
        images = extract(clip)
        for a in images:
            sys.stdout.buffer.write(struct.pack('>I', a.nbytes))
            sys.stdout.buffer.write(a)
        sys.stdout.buffer.flush()
    except Exception:
        sys.exit(1)
    finally:
        for a in images:
            a.fill(0)
