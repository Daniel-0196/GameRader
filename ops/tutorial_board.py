"""Structural features from a locally observed merge tutorial. No input or storage."""
import re
import subprocess

import cv2 as cv
import numpy as np


def fit_grid(cols, rows, *, reject_conflict=False):
    """Fit the 7-column board from independent edge votes, not icon centroids."""
    def hits(points, positions):
        return sum(max([v for x, v in points if abs(x-y) <= 4 and v >= 12] or [0]) > 0 for y in positions)
    fits = []
    for x, left in cols:
        if x > 85 or x < 12 or left < 52:
            continue
        for r, right in cols:
            step = (r-x)/7
            if right < 52 or not (80 <= step <= 99 and abs(x+r-720) <= 10):
                continue
            vx = hits(cols, [x+step*i for i in range(8)])
            for y, top in rows:
                if not 300 <= y <= 410 or top < 44:
                    continue
                vy = hits(rows, [y+step*i for i in range(6)])
                if vx >= 6 and vy >= 5:
                    fits.append([x, y, int(round(step*10)), vx, vy])
    if not fits:
        return []
    # Adjacent full rows support the same lattice. Different phases conflict.
    fits.sort(key=lambda g:g[1])
    lead = fits[0]
    for f in fits[1:]:
        if f[0] != lead[0] or f[2] != lead[2] or abs(f[1]-lead[1]-lead[2]/10) > 4:
            if reject_conflict:
                raise ValueError('Conflicting board phases')
            return []
    return lead


def cells(grid, frame):
    if not grid:
        return {}
    x, y, tenths, _, _ = grid
    pitch = tenths/10
    out = {}
    for row in range(6):
        for col in range(7):
            cx, cy = round(x+(col+.5)*pitch), round(y+(row+.5)*pitch)
            tile = frame[cy-34:cy+34, cx-34:cx+34]
            gray = cv.cvtColor(tile, cv.COLOR_BGR2GRAY)
            hsv = cv.cvtColor(tile, cv.COLOR_BGR2HSV)
            if (gray > 142).mean() < .06 and gray.mean() < 90:
                continue
            out[(row+1, col+1)] = [cx, cy, int(gray.mean()), int(gray.std()),
                int(100*(gray > 142).mean()), int(100*((hsv[:, :, 1] > 99) & (hsv[:, :, 2] > 160)).mean())]
    return out


def compare(frame, a, b):
    """Return the alignment-corrected similarity of two entire central patches."""
    x, y = a[:2]
    u, v = b[:2]
    patch = frame[y-30:y+30, x-30:x+30]
    target = frame[v-35:v+35, u-35:u+35]
    if cv.cvtColor(patch, cv.COLOR_BGR2GRAY).std() < 12:
        return [0, 255, 100]
    result = cv.matchTemplate(target, patch, cv.TM_CCOEFF_NORMED)
    _, best, _, (i, j) = cv.minMaxLoc(result)
    diff = cv.absdiff(patch, target[j:j+60, i:i+60])
    return [max(0, round(best*100)), int(diff.mean()), round(100*(diff.max(axis=2)>30).mean())]


def bubble_rect(frame):
    # Detect a large white speech bubble below the active board. Exclude HUD.
    crop = frame[760:1220]
    hsv = cv.cvtColor(crop, cv.COLOR_BGR2HSV)
    mask = cv.inRange(hsv, (0, 0, 208), (179, 54, 255))
    mask = cv.morphologyEx(mask, cv.MORPH_CLOSE, np.ones((7, 7), np.uint8))
    options = []
    for c in cv.findContours(mask, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE)[-2]:
        x, y, w, h = cv.boundingRect(c)
        if 340 <= w <= 690 and 80 <= h <= 265 and y > 0 and y+h < 460 and cv.contourArea(c) >= .70*w*h:
            options.append([x, y+760, w, h])
    return options[0] if len(options) == 1 else []


WORDS = {
    'merge': r'\b(?:merge|merging|combining|combine|match|merges|merged)\b',
    'move': r'\b(?:move|moving|drag|swipe|slide|drop|dragging)\b',
    'pair': r'\b(?:pair|two|2|both|identical|same|matching|another|together|each other)\b',
    'make': r'\b(?:get|making|create|produce|make|build|upgrade|better|higher|new)\b',
    'tap': r'\b(?:hit|click|tap|press|touch|pick)\b',
    'order': r'\b(?:order|give|submit|customer|serve|delivery|request|deliver|send)\w*\b',
    'cost': r'[$€£¥]|\b(?:energy|watch|price|need to pay|cost|buy|pay|spend|money|ad|shop|reward|claim|cash|currency|gem|diamonds?|coins?|minutes?|stamina|refill|sale|free trial|purchase|sell|redeem|delete|trash)\w*\b',
    'guard': r'\b(?:avoid|before|never|not|don.t|stop|undo|danger|instead|cannot|unable)\b|[@:]|\d{3,}|\b(?:consent|password|account|settings|agree|privacy|terms|verify|data|permission|accept|allow|sign|login|save|google|profile|connect)\w*\b',
    'item': r'\b(?:it|items?|things?|ingredients?|objects?|food|dish|pieces?|level|fruit|bread|cake|tomato|sandwich|vegetables?|cook)\w*\b',
    'continue': r'\b(?:continue|screen|anywhere|next|story|start)\b',
    'generator': r'\b(?:basket|bag|toolbox|cooler|box|suitcase|generator|source|producer|supply|spawn|produce|production)\w*\b',
}


def text_tags(tsv):
    words = []
    for line in tsv.decode('utf8').splitlines()[1:]:
        parts = line.split('\t', 11)
        if len(parts) == 12 and parts[0] == '5' and parts[11].strip():
            words.append((parts[11].lower().strip(), int(float(parts[10]))))
    value = ' '.join(w[0] for w in words)
    tags = [name for name, pattern in WORDS.items() if re.search(pattern, value)]
    # Only confidence, counts and named concepts cross this boundary.
    return {'tags':tags, 'words':min(120,len(words)), 'conf':max(0, min([c for _, c in words] or [0])),
            'good':min(120,sum(c >= 70 for _,c in words))}


def bubble(frame, box):
    if not box:
        return []
    x, y, w, h = box
    body = frame[y+10:y+h-12, x+15:x+w-15]
    gray = cv.cvtColor(body, cv.COLOR_BGR2GRAY)
    # Include colored emphasis that disappears on a plain luminance threshold.
    ink = (body.min(axis=2) < 176).astype(np.uint8)
    images = [gray, 255*(1-ink), cv.threshold(gray, 0, 255, cv.THRESH_OTSU|cv.THRESH_BINARY)[1]]
    readings = []
    for mode, sample in zip((6, 6, 11), images):
        image = cv.resize(sample, None, fx=3, fy=3, interpolation=cv.INTER_CUBIC)
        image = cv.copyMakeBorder(image, 22, 22, 22, 22, cv.BORDER_CONSTANT, value=255)
        call = subprocess.run(['/usr/bin/tesseract','stdin','stdout','-l','eng','--psm',str(mode),'tsv'],
            input=cv.imencode('.png',image)[1].tobytes(), stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, timeout=3, check=True,
            env={'LANG':'C.UTF-8','OMP_THREAD_LIMIT':'1','PATH':'/usr/bin:/bin'})
        readings.append(text_tags(call.stdout))
    return readings


def motion_outline(frames, grid):
    if not grid:
        return []
    x, y, step, _, _ = grid
    y2 = int(y+.6*step)
    rois = np.stack([f[y:y2, x:720-x] for f in frames])
    span = (rois.max(axis=0)-rois.min(axis=0)).max(axis=2)
    band = cv.dilate((span>36).astype(np.uint8),np.ones((17,17),np.uint8))
    track = []
    for roi in rois:
        mask = cv.inRange(roi,(195,195,195),(255,255,255)) & band
        _, _, stats, _ = cv.connectedComponentsWithStats(mask)
        choices = [[int(l+x),int(t+y),int(w),int(h),int(n//10)] for l,t,w,h,n in stats[1:] if n>=100]
        track.append(max(choices, key=lambda p:p[-1], default=[0]*5))
    return track


def geometry(frames, vertical, horizontal, read=bubble):
    grid = fit_grid(vertical, horizontal)
    box = bubble_rect(frames[-1])
    keyed = [cells(grid,f) for f in frames]
    positions = sorted({p for cells_ in keyed for p in cells_})
    stable = {}
    for p in positions:
        measures = [k[p] for k in keyed if p in k]
        if len(measures) >= len(frames)-1:
            stable[p] = [int(v) for v in np.median(np.array(measures), axis=0)]
    pairs = []
    for a, one in stable.items():
        for b, two in stable.items():
            if b <= a or abs(b[1]-a[1])+abs(b[0]-a[0]) != 1:
                continue
            scores = [compare(f, one, two) for f in frames]
            greatest = max(scores, key=lambda v:v[0]-v[1]/2)
            pairs.append([*a, *b, *greatest, sum(d[0]>=88 for d in scores)])
    pairs.sort(key=lambda p:p[4]-p[5]/2, reverse=True)
    return {'grid':grid, 'bubble':box,'tokens':read(frames[-1], box),
            'cells':[[*p,*info[2:]] for p, info in stable.items()][:14],
            'count':len(stable), 'pairs':pairs[:8], 'cursor':motion_outline(frames,grid)}
