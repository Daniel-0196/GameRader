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


def windows(positions):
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
        # Pick alternatives close to each anchor *within* this one sweep.
        # A clear frame from a different stroke must never fill a gap.
        def choices(anchor, indices):
            point = positions[anchor]
            options = []
            for idx in indices:
                u, v = positions[idx]
                distance = np.hypot(u-point[0], v-point[1])
                if distance <= .22*span:
                    options.append((distance, abs(idx-anchor), idx))
            # Cover the allowed arc including both near and far poses,
            # rather than repeating a stationary endpoint.
            ranked = [idx for _, _, idx in sorted(options)]
            if len(ranked) <= 5:
                return ranked
            return [ranked[i] for i in (0, len(ranked)-1, len(ranked)//2, 1, len(ranked)-2)]
        early, mid, late = [], [], []
        for i in group:
            projection = sum((positions[i][k]-start[k])*(end[k]-start[k]) for k in (0,1))/(span*span)
            if i < middle and -.03 <= projection <= .22:
                early.append(i)
            elif i > middle and .78 <= projection <= 1.03:
                late.append(i)
            elif .34 <= projection <= .66:
                mid.append(i)
        if middle not in mid:
            continue
        phases = [choices(a, v) for a, v in zip((group[0], middle, group[-1]), (early,mid,late))]
        if all(phases) and max(phases[0]) < min(phases[1]) and max(phases[1]) < min(phases[2]):
            found.append((span, phases))
    if not found:
        raise ValueError()
    # At most two complete sweeps. Prefer larger motion and, for ties,
    # the more recent one. Order within each triplet remains chronological.
    found.sort(key=lambda pair: (pair[0], pair[1][0][0]), reverse=True)
    return [phases for _, phases in found[:2]]


def moments(positions):
    return tuple(phase[0] for phase in windows(positions)[0])


def extract(video, decode=read_movie, locate=location, *, alternatives=False):
    positions = [locate(f) for f in decode(video)]
    if not 40 <= len(positions) <= 360:
        raise ValueError()
    sweeps = windows(positions)
    if not alternatives:
        sweeps = [[[phase[0]] for phase in sweeps[0]]]
    wanted = {i for s in sweeps for p in s for i in p}
    images = {}
    size = 0
    try:
        for i, frame in enumerate(decode(video)):
            if i not in wanted:
                continue
            ok, png = cv.imencode('.png', frame)
            if not ok:
                raise ValueError()
            images[i] = png
            size += png.nbytes + 6
            if size > 18*1024*1024 - 20:
                raise ValueError()
            if len(images) == len(wanted):
                break
        if set(images) != wanted:
            raise ValueError()
        if not alternatives:
            return [images[phase[0]] for phase in sweeps[0]]
        return [[[(i,images[i]) for i in phase] for phase in sweep] for sweep in sweeps]
    except Exception:
        for a in images.values():
            a.fill(0)
        raise


def write_windows(stream, sweeps):
    stream.write(struct.pack('>4sB', b'GRF2',len(sweeps)))
    for phases in sweeps:
        for choices in phases:
            stream.write(struct.pack('>B',len(choices)))
            for index, image in choices:
                stream.write(struct.pack('>HI',index,image.nbytes))
                stream.write(image)
    stream.flush()


if __name__ == '__main__':
    sweeps = []
    try:
        if os.geteuid() == 0 or sys.stdout.isatty() or len(sys.argv) != 1:
            raise ValueError()
        cv.setNumThreads(1)
        clip = sys.stdin.buffer.read(4*1024*1024+1)
        if not 4 <= len(clip) <= 4*1024*1024:
            raise ValueError()
        sweeps = extract(clip,alternatives=True)
        write_windows(sys.stdout.buffer,sweeps)
    except Exception:
        sys.exit(1)
    finally:
        for phases in sweeps:
            for choices in phases:
                for _, image in choices:
                    image.fill(0)
