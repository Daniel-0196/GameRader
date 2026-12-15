"""Offline evidence for the Foodstars title and Gossip Harbor initial document. Never persist pixels or OCR."""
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
from entry_form import refine, CHOICES

# A single low confidence glyph in background artwork must be examined in
# context. It can never override an actual price or a choice on the button.
EXCLUDE = tuple(FLAGS[k] for k in (
    'age', 'tracking', 'connect', 'verify', 'privacy-risk', 'loading', 'resource',
    'legal', 'settings', 'data', 'agreement', 'terms', 'privacy', 'policy', 'service'))
MONEY = tuple(BARRIERS[k] for k in (
    'amount', 'store', 'subscription', 'balance', 'energy', 'time', 'promotion'))
UNITS = r'\b(?:usd|hkd|cny|cost|cash|credits?|spend|renew|unlock|purchase|vip)\b|[₹₩₽¢₫₱฿￥]'
OTHER = r'\b(?:agree\w*|accept\w*|consent\w*|decline|reject|cancel|start|confirm|allow|choose|permit|skip)\b'


def overlaps(a, b, dx=0, dy=0):
    x, y, w, h = a
    u, v, m, n = b
    return x < u+m+dx and u < x+w+dx and y < v+n+dy and v < y+h+dy


def price_evidence(tokens, box, version):
    """Only the pinned installed build can explain an isolated footer token.

    Retain the original words for all other checks. This normalization applies
    to the decimal test alone. Never ignore an amount, unit, currency symbol,
    offer, countdown or text in or adjacent to the action.
    """
    text=' '.join(t.casefold() for t, _, _ in tokens)
    if any(re.search(pattern, text) for pattern in MONEY):
        return 'charge-label'
    if re.search(UNITS, text):
        return 'charge-unit'
    decimal=r'[0-9][.,][0-9]{2}\b'
    for token, conf, rect in tokens:
        if not re.search(decimal, token):
            continue
        x,y,w,h=rect
        if token.casefold() not in (version, 'v'+version, 'ver.'+version, 'version:'+version):
            return 'decimal-value'
        if not (conf>=60 and 0<x<x+w<=720 and 0<h<=49 and (y>=1120 or y+h<=135)
                and not overlaps(rect,box,90,100)):
            return 'version-position'
        if any(other != rect and overlaps(rect, other, 90, 18) and re.search(r'[$€£¥₹₩￥]|[0-9]', name)
               for name, _, other in tokens):
            return 'version-context'


def qualify(p, box, layouts, reasons=None):
    def hold(stage, why):
        if reasons is not None:
            reasons.append(why)
        return stage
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
        issue=price_evidence(tokens,box,'1.60.0')
        if issue:
            return hold('price', issue)
        if (set(details['tags']) - {'play', 'symbol', 'agree'} or re.search(r'\btrack\w*\b', content)
                or any(re.search(pattern, content) for pattern in EXCLUDE)):
            return hold('choice', 'extra-text')
        label = [(c, b) for t, c, b in tokens if t.strip('.,!') == 'play']
        if len(label) != 1 or label[0][0] < 90 or not overlaps(label[0][1], box):
            return 'label'
        for token, conf, rect in tokens:
            if re.search(OTHER, token):
                # No competing label. A weak background fragment needs to
                # disappear in the other layout and stay off the target.
                if conf >= 45 or overlaps(rect, box) or not re.search(notice.TOPICS['agree'], token):
                    return hold('choice', 'other-action')
                weak.append(rect)
            if re.search(notice.TOPICS['symbol'], token):
                symbols.append((conf, rect))
            if re.search('[0-9]', token) and overlaps(rect, box, 50, 16):
                return hold('price', 'near-number')
    if len(weak) > 1:
        return hold('choice', 'repeat-agree')
    if symbols:
        marks = p.get('marks') or {}
        probes = marks.get('probes', [])
        if (len(symbols) != 1 or symbols[0][0] >= 25 or overlaps(symbols[0][1], box) or
                marks.get('relation') not in ('near', 'apart') or marks.get('digits') is not False or
                len(probes) != 4 or any(v['tags'] or v['confidence'] for v in probes) or
                sum(v['digits'] for v in probes) > 1):
            return hold('price', 'mark-context')
    return 'matched'


def scan_unit(frame, layouts, box, read):
    """Read only. Revisit the strongest charge signal with four enlarged
    views. The fixed result codes cannot be used to infer a tap coordinate.
    """
    if not box:
        return
    words=[word for _,tokens in layouts for word in tokens]
    hits=[word for word in words if re.search(UNITS,word[0].lower())]
    if not hits:
        return
    token,confidence,rect=max(hits,key=lambda item:item[1])
    x,y,w,h=rect
    if not (0<=x<x+w<=720 and 0<=y<y+h<=1280 and w<=360 and h<=190):
        return
    glyph=re.search(r'[₹₩₽¢₫₱฿￥]',token)
    category=(1 if glyph else 2 if re.search(r'\b(?:usd|hkd|cny)\b',token) else
              3 if re.search(r'\b(?:unlock|vip)\b',token) else
              4 if re.search(r'\b(?:credits?|cash)\b',token) else 5)
    location=2 if overlaps(rect,box) else 1 if overlaps(rect,box,140,80) else 0
    adjacent=int(any(re.search('[0-9]',t) and overlaps(b,rect,110,32) for t,_,b in words))
    patch=frame[max(0,y-43):y+h+43,max(0,x-130):x+w+130]
    gray=cv.resize(cv.cvtColor(patch,cv.COLOR_BGR2GRAY),None,fx=2,fy=2,interpolation=cv.INTER_CUBIC)
    ink=cv.threshold(gray,0,255,cv.THRESH_BINARY|cv.THRESH_OTSU)[1]
    votes=digits=readable=0
    for source in (gray,ink):
        png=cv.imencode('.png',source)[1].tobytes()
        for mode in (11,6):
            details,items=read(png,mode)
            text=' '.join(t for t,_,_ in items)
            readable+=int(any(c>=60 for t,c,b in items))
            digits+=int(bool(re.search('[0-9]',text)))
            votes+=int(bool(set(details['tags'])-{'play'}) or bool(re.search(UNITS,text))
                       or any(re.search(pattern,text) for pattern in MONEY))
    return [category,min(100,confidence),min(20,len(hits)),location,adjacent,readable,votes,digits]


def identify(frame, raw, read=notice.run, reasons=None, scan=None):
    layouts = []

    def collect(data, mode):
        answer = read(data, mode)
        if data is raw:
            layouts.append(answer)
        return answer

    p, box = notice.page(frame, raw, collect)
    result = qualify(p, box, layouts, reasons)
    if scan is not None and reasons and reasons[-1]=='charge-unit' and result=='price':
        detail=scan_unit(frame,layouts,box,read)
        if detail:
            scan.extend(detail)
    return result, box if result == 'matched' else None


# The approved initial Terms / Privacy notice is separate from any
# opt-in, tracking preference, age statement or account action.
DOCUMENT = ('terms', 'privacy', 'data')
NOT_ALLOWED = ('age', 'tracking', 'connect', 'verify', 'privacy-risk', 'loading',
               'resource', 'settings', 'purchase')
EXTRA = (r'\b(?:third|partners?|share\w*|sharing|vendors?|thirdparty|cookies?|analy\w*|'
         r'market\w*|tracking|email|e-mail|under [0-9]+|minor|guardian|birth\w*|'
         r'subscribe\w*|promotion\w*|opt\w*|send|notify|decline|disagree|all|'
         r'permission\w*|authorize|custom\w*|region|age|location|gps|choices?|'
         r'allow|ads?|campaign\w*|tailor\w*|targeted|revoke|reject)\b')


def agreement(p, box, layouts, glyphs, reasons=None):
    if not box or p['basis'] != 'surface' or p['controls'] != 1 or p['squares'] or len(layouts) != 2:
        return 'choice'
    x, y, w, h, color = box
    if not (145 <= w <= 620 and 48 <= h <= 184 and 480 <= y < y+h <= 1220 and
            abs(x+w/2-360) <= 62 and color in ('green', 'blue', 'teal', 'yellow', 'orange', 'purple')):
        return 'geometry'
    for details, words in layouts:
        text = ' '.join(token for token, _, _ in words)
        if (set(details['tags']) != {'notice', 'rule', 'agree', 'data'} or
                any(re.search(FLAGS[k], text) for k in NOT_ALLOWED) or
                price_evidence(words,box[:4],'4.14.0') or re.search(EXTRA, text)):
            if reasons is not None:
                reasons.append('optional-text' if re.search(EXTRA, text) else 'extra-text')
            return 'choice'
        # Require both layouts to actually read the legal documents and
        # the collection statement. Do not infer consent from one word.
        if (not 20 <= len(words) <= 90 or not all(re.search(FLAGS[k], text) for k in DOCUMENT)
                or not all(any(re.search(BARRIERS[k], token) and c >= 82 and not overlaps(rect, box[:4])
                               for token, c, rect in words)
                           for k in ('document', 'collect', 'personal', 'agree', 'accept'))):
            return 'layout'
    if len(p['button']) != 4 or any(set(b['tags']) - {'agree'} for b in p['button']):
        return 'button'
    probes = (glyphs or {}).get('probes', [])
    if not glyphs or glyphs['basis'] != 1 or len(probes) != 3:
        return 'button'
    accept = CHOICES.index('accept')
    # All six letters must be isolated in at least two independent
    # thresholds. An alternate word or a separate choice vetoes the tap.
    if any(k not in (accept, 1) or (k == 1 and c >= 45) or not centered
           for k, c, n, count, edges, centered in probes):
        return 'button'
    if sum(k == accept and c >= 90 and n == 1 and count == 6 for k, c, n, count, edges, _ in probes) < 2:
        return 'button'
    if not any(k == accept and c >= 90 and not edges for k, c, _, _, edges, _ in probes):
        return 'button'
    return 'matched'


def document(frame, raw, read=notice.run, reasons=None):
    layouts = []

    def collect(data, mode):
        answer = read(data, mode)
        if data is raw:
            layouts.append(answer)
        return answer

    p, box = notice.page(frame, raw, collect)
    if not box or len(box) != 5:
        return 'choice', None
    glyphs = refine(frame, [{'labels': []}, {'labels': []}], [box], reader=read)
    stage = agreement(p, box, layouts, glyphs, reasons)
    return stage, box[:4] if stage == 'matched' else None


def inspect(stream, check=identify):
    frames = []
    targets = []
    # Drain the entire two-image request before any OCR can reject the first
    # image. Otherwise a successful early exit can produce EPIPE in Node and
    # hide the actual safety decision. Never echo the bytes or OCR text.
    bounded = stream.read(12 * 1024**2 + 9)
    if len(bounded) > 12 * 1024**2 + 8:
        raise ValueError()
    from io import BytesIO
    stream = BytesIO(bounded)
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
        if sys.stdin.isatty() or sys.stdout.isatty() or sys.argv[1:] not in (['foodstars'], ['gossip']):
            raise ValueError()
        reasons,scan = [],[]
        if sys.argv[1] == 'gossip':
            result = inspect(sys.stdin.buffer, lambda f, raw: document(f, raw, reasons=reasons))
        else:
            result = inspect(sys.stdin.buffer, lambda f, raw: identify(f, raw, reasons=reasons, scan=scan))
        if len(scan)==8 and result['stage']=='price':
            result['scan']=scan
        if reasons and result['stage'] != 'matched':
            result['note'] = reasons[0]
        print(json.dumps(result, separators=(',', ':')))
    except Exception as error:
        issue = 'image' if isinstance(error, (ValueError, cv.error, struct.error)) else 'reader'
        print(json.dumps({'stage': 'unavailable', 'note': issue}))
