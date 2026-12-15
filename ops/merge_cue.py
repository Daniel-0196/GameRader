"""One-frame visual proposal only. No OCR, input or device access."""
import cv2 as cv
import numpy as np


def highlighted(frame):
    # Closed gold square rims with an unobstructed, centered inner opening.
    gold = cv.inRange(cv.cvtColor(frame, cv.COLOR_BGR2HSV), (19, 114, 202), (36, 255, 255))
    contours, hierarchy = cv.findContours(gold, cv.RETR_TREE, cv.CHAIN_APPROX_SIMPLE)[-2:]
    tiles = []
    for i, contour in enumerate(contours):
        x, y, w, h = cv.boundingRect(contour)
        child = hierarchy[0, i, 2]
        if child < 0 or not (64 <= w <= 138 and abs(w-h) <= 3):
            continue
        a, b, c, d = cv.boundingRect(contours[child])
        margins = (a-x, b-y, x+w-a-c, y+h-b-d)
        if (cv.contourArea(contour) >= .86*w*h and cv.contourArea(contours[child]) >= .82*c*d
                and min(margins) >= 2 and max(margins) <= w*.14 and max(margins)-min(margins) <= 3):
            tiles.append((x+w//2, y+h//2, max(w, h)))
    return tiles


def arrow(frame, first, second):
    # Prefer rejection to inferring direction from identical icons.
    x, y, size = first
    u, v, _ = second
    if abs(y-v) > 3 or not size+26 <= u-x <= size*3:
        return 0
    white = cv.inRange(frame[y-size//2:y+size//2, x+size//2:u-size//2],
                       (229, 229, 229), (255, 255, 255))
    contours = cv.findContours(white, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE)[-2]
    if len(contours) != 1:
        return 0
    l, t, w, h = cv.boundingRect(contours[0])
    rows, cols = white.shape
    if not (l >= 2 and l+w <= cols-2 and 16 <= h <= size*.7 and 1.2 <= w/h <= 3.4
            and abs(l+w/2-cols/2) <= size*.18 and abs(t+h/2-rows/2) <= size*.11):
        return 0
    mark = cv.resize(white[t:t+h, l:l+w], (80, 48), interpolation=cv.INTER_NEAREST) > 0
    shape = np.zeros((48, 80), np.uint8)
    cv.fillPoly(shape, [np.int32([[0,16],[44,16],[44,0],[79,24],[44,47],[44,31],[0,31]])], 1)
    scores = [(mark & s).sum() / (mark | s).sum() for s in (shape, shape[:, ::-1])]
    if max(scores) >= .82 and abs(scores[0]-scores[1]) > .23:
        return 1 if scores[0] > scores[1] else -1
    return 0


def same_pair(frame, tiles):
    # Ignore the two rims. Insist on textured, colored foreground and nearly
    # pixel-identical interiors. Uniform empty slots are never evidence.
    r = int(.36 * min(tile[2] for tile in tiles))
    a, b = [frame[y-r:y+r, x-r:x+r] for x, y, _ in tiles]
    diff = cv.absdiff(a, b)
    if diff.mean() > 2.5 or (diff.max(axis=2) > 18).mean() > .008:
        return False
    gray = cv.cvtColor(a, cv.COLOR_BGR2GRAY)
    saturation = cv.cvtColor(a, cv.COLOR_BGR2HSV)[:, :, 1]
    if gray.std() < 28 or (saturation > 100).mean() < .18 or (cv.Canny(gray, 65, 145) > 0).mean() < .04:
        return False
    # Scan the entire frame for an extra occurrence, including dimmed icons.
    board = cv.resize(frame, (360, 640), interpolation=cv.INTER_AREA)
    for side in (round(.87*r), r, round(1.13*r)):
        icon = cv.resize(a, (side, side), interpolation=cv.INTER_AREA)
        score = cv.matchTemplate(board, icon, cv.TM_CCOEFF_NORMED)
        for x, y, _ in tiles:
            l, t = (x-side)//2, (y-side)//2
            patch = score[t-2:t+3, l-2:l+3]
            if side == r and patch.max() < .92:
                return False
            score[t-r//2:t+r//2, l-r//2:l+r//2] = -1
        if score.max() >= .74:
            return False
    return True


def candidate(frame, summary):
    """Return [source_x,source_y,target_x,target_y] or None. Require independent frame verification."""
    try:
        if not isinstance(frame, np.ndarray) or frame.shape != (1280, 720, 3) or frame.dtype != np.uint8:
            return None
        a, b = summary['layouts']
        if (summary['buttons'] != [] or summary['detail'] != [] or summary.get('box') is not None
                or summary.get('kind', 'unknown') != 'unknown' or a['mergeCue'] != b['mergeCue']
                or a['mergeCue'] not in ('same', 'drag') or a['words'] != b['words']):
            return None
        for p in (a, b):
            if (p['flags'] != ['play'] or p['labels'] != [] or p['spend'] is not False
                    or p['exactStory'] is not False or p['exactGoogle'] is not False
                    or type(p['words']) is not int or not 3 <= p['words'] <= 12):
                return None
        tiles = highlighted(frame)
        if len(tiles) != 2 or abs(tiles[0][2]-tiles[1][2]) > 2:
            return None
        if any(not (s+4 <= x <= 716-s and 240 <= y <= 1170) for x, y, s in tiles):
            return None
        vertical = abs(tiles[0][0]-tiles[1][0]) <= 3
        tiles.sort(key=lambda p: p[int(vertical)])
        if vertical:
            direction = arrow(frame.swapaxes(0, 1), *((y, x, s) for x, y, s in tiles))
        else:
            direction = arrow(frame, *tiles)
        if direction and same_pair(frame, tiles):
            return [v for tile in tiles[::direction] for v in tile[:2]]
    except (KeyError, TypeError, IndexError, ValueError, cv.error):
        pass
    return None
