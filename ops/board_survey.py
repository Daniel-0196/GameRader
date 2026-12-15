"""Local-only board measurements. No images, text or device commands leave this worker."""
from pathlib import Path
import sys
import json
import struct

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cv2 as cv
import numpy as np
from confirm_shape import decode
from entry_screen import ocr
from merge_cue import highlighted
from tutorial_board import geometry

TOP, BOTTOM = 256, 1040
COUNT = 6


def require(ok):
    if not ok:
        raise ValueError()


def peaks(v, count, gap=12):
    scores = np.array(v, dtype=float)
    found = []
    for _ in range(count):
        idx = int(np.argmax(scores))
        if scores[idx] < 1:
            break
        found.append([idx, min(100, int(round(scores[idx])))])
        scores[max(0, idx-gap):idx+gap+1] = 0
    return found


def seams(roi, vertical):
    # Consistency of long straight edges, separately from textured object interiors.
    source = roi if vertical else roi.transpose(1, 0, 2)
    diff = np.zeros(source.shape[:2], np.uint8)
    diff[:, 1:-1] = cv.absdiff(source[:, 2:], source[:, :-2]).max(axis=2)
    edges = cv.morphologyEx((diff > 6).astype(np.uint8), cv.MORPH_OPEN, np.ones((12, 1), np.uint8))
    scores = edges.mean(axis=0)*100
    result = peaks(scores, 14)
    return [[x+(0 if vertical else TOP), val] for x, val in result]


def regions(mask, limit=8, min_area=350, close=9):
    blur = cv.morphologyEx(mask.astype(np.uint8), cv.MORPH_CLOSE,
                          cv.getStructuringElement(cv.MORPH_ELLIPSE, (close, close)))
    labels, _, stats, _ = cv.connectedComponentsWithStats(blur)
    boxes = []
    for l, t, w, h, n in stats[1:]:
        if n >= min_area and min(w, h) >= 10:
            boxes.append([int(l), int(t)+TOP, int(w), int(h), int(round(n/100))])
    return sorted(boxes, key=lambda p: -p[-1])[:limit]


def recurring(roi):
    # Inspect small textured regions at repeated offsets. This includes repeated
    # decoration and locked cells. No match here is evidence of a legal merge.
    small = cv.resize(roi, (360, (BOTTOM-TOP)//2), interpolation=cv.INTER_AREA)
    gray = cv.cvtColor(small, cv.COLOR_BGR2GRAY)
    sat = cv.cvtColor(small, cv.COLOR_BGR2HSV)[:, :, 1]
    pts = cv.goodFeaturesToTrack(gray, 96, .013, 17, blockSize=5)
    if pts is None:
        return []
    choices = []
    for x, y in np.int32(pts.reshape(-1, 2)):
        x, y = int(x), int(y)
        r = 15
        if min(x, y, gray.shape[1]-x, gray.shape[0]-y) < r+1:
            continue
        tile = small[y-r:y+r, x-r:x+r]
        bright = int(gray[y-r:y+r, x-r:x+r].mean())
        if gray[y-r:y+r, x-r:x+r].std() < 14 or sat[y-r:y+r, x-r:x+r].mean() < 16:
            continue
        match = cv.matchTemplate(small, tile, cv.TM_CCOEFF_NORMED)
        match[max(0, y-r-27):y+r+13, max(0, x-r-27):x+r+13] = -1
        _, score, _, (u, v) = cv.minMaxLoc(match)
        if score < .80:
            continue
        delta = int(cv.absdiff(tile, small[v:v+2*r, u:u+2*r]).mean())
        a = [2*x, TOP+2*y]
        b = [2*(u+r), TOP+2*(v+r)]
        first, second = sorted((a, b))
        choices.append(first+second+[int(round(100*score)), delta, bright])
    out = []
    for p in sorted(choices, key=lambda a: -(a[4]-a[5]*.4+a[6]*.05)):
        if all(max(abs(q[k]-p[k]) for k in range(4)) >= 45 for q in out):
            out.append(p)
        if len(out) == 8:
            break
    return out


def survey(frames):
    require(len(frames) == COUNT)
    require(all(a.dtype == np.uint8 and a.shape == (1280, 720, 3) for a in frames))
    views = [a[TOP:BOTTOM] for a in frames]
    # Temporal median suppresses a moving hint without retaining the original views.
    work = np.stack(views)
    work.partition((0, 2, 3, 5), axis=0)
    base = cv.addWeighted(work[2], .5, work[3], .5, 0)
    spread = cv.absdiff(work[-1], work[0]).max(axis=2)
    hsv = cv.cvtColor(base, cv.COLOR_BGR2HSV)
    light = cv.cvtColor(base, cv.COLOR_BGR2GRAY)
    sat, value = hsv[:, :, 1], hsv[:, :, 2]
    activity = []
    for img in views:
        changed = cv.absdiff(img, base).max(axis=2) > 38
        active = regions(changed, 1, 150, 7)
        activity.append(active[0] if active else [0]*5)
    rims = [[int(x), int(y), int(w)] for x, y, w in highlighted(frames[0]) if TOP <= y < BOTTOM]
    return {
        'vertical': seams(base, True), 'horizontal': seams(base, False),
        'rims': rims[:8], 'matches': recurring(base), 'motion': regions(spread > 38),
        'light': regions(light > 168), 'vivid': regions((value >= 175) & (sat > 100)),
        'white': regions((value >= 214) & (sat < 35), min_area=250, close=5),
        'path': activity,
        'levels': [int(np.percentile(light, n)) for n in (10, 50, 90, 98)],
        'animated': round(1000*float((spread > 38).mean())),
    }


def guarded(stream, check=ocr):
    frames = []
    try:
        for i in range(COUNT):
            n, = struct.unpack('>I', stream.read(4))
            require(0 < n <= 6*1024**2)
            data = stream.read(n)
            require(len(data) == n)
            frame = decode(data)
            require(frame is not None)
            frames.append(frame)
            # Do not export even layout metrics if any endpoint is no longer eligible.
            if i in (0, COUNT-1):
                for mode in (11, 6):
                    p = check(data, mode)
                    if (p['flags'] or p['labels'] or p['spend'] is not False or
                            not 1 <= p['words'] <= 60 or p['mergeCue'] != 'none'):
                        return {'stage': 'guard'}
        require(not stream.read(1))
        result = survey(frames)
        result['detail'] = geometry(frames, result['vertical'], result['horizontal'])
        return {'stage':'measured', **result}
    finally:
        for frame in frames:
            frame.fill(0)


if __name__ == '__main__':
    try:
        cv.setNumThreads(1)
        require(len(sys.argv) == 1 and not sys.stdin.isatty() and not sys.stdout.isatty())
        print(json.dumps(guarded(sys.stdin.buffer), separators=(',', ':')))
    except Exception:
        print('{"stage":"unavailable"}')
