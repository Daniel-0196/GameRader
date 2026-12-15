"""Offline evidence for the Foodstars title page. Never persist pixels or OCR."""
import json
from pathlib import Path
import re
import struct
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cv2 as cv
import numpy as np
import notice_view as notice
from confirm_shape import decode
from entry_screen import FLAGS, BARRIERS

# A single low confidence glyph in background artwork must be examined in
# context. It can never override an actual price or a choice on the button.
EXCLUDE = tuple(FLAGS[k] for k in (
    'age', 'tracking', 'connect', 'verify', 'privacy-risk', 'loading', 'resource',
    'legal', 'settings', 'data', 'agreement', 'terms', 'privacy', 'policy', 'service'))
MONEY = tuple(BARRIERS[k] for k in (
    'amount', 'store', 'subscription', 'balance', 'energy', 'time', 'promotion')) + (
    r'\b(?:usd|hkd|cny|cost|cash|credits?|spend|renew|unlock|purchase|vip)\b|[0-9][.,][0-9]{2}\b',
    r'[₹₩₽¢₫₱฿￥]')
OTHER = r'\b(?:agree\w*|accept\w*|consent\w*|decline|reject|cancel|start|confirm|allow|choose|permit|skip)\b'


def overlaps(a, b, dx=0, dy=0):
    x, y, w, h = a
    u, v, m, n = b
    return x < u+m+dx and u < x+w+dx and y < v+n+dy and v < y+h+dy


def qualify(p, box, layouts):
    if p['basis'] != 'word' or p['controls'] or p['squares'] or not box:
        return 'choice'
    x, y, w, h = box
    if not (80 <= w <= 288 and 36 <= h <= 119 and abs(x+w/2-360) <= 100 and
            480 <= y < y+h <= 1220):
        return 'geometry'
    if len(p['button']) != 4 or not all(b['choice'] == 'play' and b['words'] == 1 and
            b['conf'] >= 82 and b['tags'] == ['play'] for b in p['button']):
        return 'button'
    if len(layouts) != 2:
        return 'layout'
    weak = []
    symbols = []
    for details, tokens in layouts:
        content = ' '.join(w[0] for w in tokens)
        if any(re.search(pattern, content) for pattern in MONEY):
            return 'price'
        if (set(details['tags']) - {'play', 'symbol', 'agree'} or re.search(r'\btrack\w*\b', content)
                or any(re.search(pattern, content) for pattern in EXCLUDE)):
            return 'choice'
        label = [(c, b) for t, c, b in tokens if t.strip('.,!') == 'play']
        if len(label) != 1 or label[0][0] < 90 or not overlaps(label[0][1], box):
            return 'label'
        for token, conf, rect in tokens:
            if re.search(OTHER, token):
                # No competing label. A weak background fragment needs to
                # disappear in the other layout and stay off the target.
                if conf >= 45 or overlaps(rect, box) or not re.search(notice.TOPICS['agree'], token):
                    return 'choice'
                weak.append(rect)
            if re.search(notice.TOPICS['symbol'], token):
                symbols.append((conf, rect))
            if re.search('[0-9]', token) and overlaps(rect, box, 50, 16):
                return 'price'
    if len(weak) > 1:
        return 'choice'
    if symbols:
        marks = p.get('marks') or {}
        probes = marks.get('probes', [])
        if (len(symbols) != 1 or symbols[0][0] >= 25 or overlaps(symbols[0][1], box) or
                marks.get('relation') not in ('near', 'apart') or marks.get('digits') is not False or
                len(probes) != 4 or any(v['tags'] or v['confidence'] for v in probes) or
                sum(v['digits'] for v in probes) > 1):
            return 'price'
    return 'matched'


def identify(frame, raw, read=notice.run):
    layouts = []

    def collect(data, mode):
        answer = read(data, mode)
        if data is raw:
            layouts.append(answer)
        return answer

    p, box = notice.page(frame, raw, collect)
    result = qualify(p, box, layouts)
    return result, box if result == 'matched' else None


def inspect(stream, check=identify):
    frames = []
    targets = []
    try:
        for _ in range(2):
            n, = struct.unpack('>I', stream.read(4))
            if not 0 < n <= 6 * 1024**2:
                raise ValueError()
            raw = stream.read(n)
            frame = decode(raw)
            if frame is None or len(raw) != n:
                raise ValueError()
            frames.append(frame)
            stage, box = check(frame, raw)
            if stage != 'matched':
                return {'stage': stage}
            targets.append(box)
        if stream.read(1) or not targets[0] or targets[0] != targets[1]:
            return {'stage': 'moved'}
        x, y, w, h = targets[0]
        if not np.array_equal(*[f[y:y+h, x:x+w] for f in frames]):
            return {'stage': 'moved'}
        # Coordinates travel only through an anonymous pipe to the live
        # observer process. The public status gets a fixed category only.
        return {'stage': 'matched', 'box': targets[0]}
    finally:
        for frame in frames:
            frame.fill(0)


if __name__ == '__main__':
    try:
        cv.setNumThreads(1)
        if sys.stdin.isatty() or sys.stdout.isatty() or len(sys.argv) != 1:
            raise ValueError()
        print(json.dumps(inspect(sys.stdin.buffer), separators=(',', ':')))
    except Exception:
        print('{"stage":"unavailable"}')
