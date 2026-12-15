"""Cost-free control on exactly three scrubbed 216x384 thumbnails.

No video, board measurements, expected cells, game text, account or network.
Only a single high-contrast moving pointer with a clear sweep is considered.
"""

import itertools
import json
import os
import struct
import sys
import cv2 as cv
import numpy as np


def observations(image):
    if image is None or image.shape != (384, 216, 3) or image.dtype != np.uint8:
        raise ValueError()
    light = cv.inRange(image, (189, 189, 189), (255, 255, 255))
    try:
        _, _, boxes, _ = cv.connectedComponentsWithStats(light)
        return [(int(x), int(y), int(n)) for x, y, w, h, n in boxes[1:]
                if 14 <= w <= 35 and 14 <= h <= 35 and 152 <= n <= 655
                and .67 <= w/h <= 1.42 and x > 0 and y > 0 and x+w < 216 and y+h < 384]
    finally:
        light.fill(0)


def propose(views):
    # Track the leading corner of a white tutorial glove. A stationary label
    # must not become a movement, even if it disappears under an OCR mask.
    if len(views) != 3:
        raise ValueError()
    if any(not 1 <= len(view) <= 6 for view in views):
        return {'action': 'wait'}
    choices = []
    for a, b, c in itertools.product(*views):
        dx, dy = c[0]-a[0], c[1]-a[1]
        span = (dx*dx + dy*dy)**.5
        if not 13 <= span <= 42:
            continue
        areas = [t[2] for t in (a, b, c)]
        if min(areas) < .7 * max(areas):
            continue
        # Reject turnarounds, arbitrary jumps and ambiguous alternatives.
        u, v = b[0]-a[0], b[1]-a[1]
        if not .18 <= (u*dx + v*dy) / (span*span) <= .82 or abs(u*dy-v*dx) > 4*span:
            continue
        if any(any(abs(p[0]-t[0]) < 4 and abs(p[1]-t[1]) < 4 for p in view)
               for t, view in ((a, views[2]), (c, views[0]))):
            continue
        choices.append((a, c))
    if len(choices) != 1:
        return {'action': 'wait'}

    def point(t):
        return [round(t[0]*999/215), round(t[1]*999/383)]

    start, end = choices[0]
    return {'action': 'drag', 'from': point(start), 'to': point(end)}


def read_views(stream):
    views = []
    for _ in range(3):
        size, = struct.unpack('>I', stream.read(4))
        if not 57 <= size <= 300000:
            raise ValueError()
        data = bytearray(stream.read(size))
        try:
            if (len(data) != size or data[:8] != b'\x89PNG\r\n\x1a\n'
                    or data[8:16] != b'\0\0\0\rIHDR' or struct.unpack('>II', data[16:24]) != (216, 384)):
                raise ValueError()
            frame = cv.imdecode(np.frombuffer(data, dtype=np.uint8), cv.IMREAD_COLOR | cv.IMREAD_IGNORE_ORIENTATION)
            try:
                views.append(observations(frame))
            finally:
                if frame is not None:
                    frame.fill(0)
        finally:
            data[:] = bytes(len(data))
    if stream.read(1):
        raise ValueError()
    return views


if __name__ == '__main__':
    try:
        if os.geteuid() == 0 or sys.stdout.isatty() or len(sys.argv) != 1:
            raise ValueError()
        cv.setNumThreads(1)
        print(json.dumps(propose(read_views(sys.stdin.buffer)), separators=(',', ':')))
    except Exception:
        sys.exit(1)
