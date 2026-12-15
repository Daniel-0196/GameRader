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


def qualify(p, box, layouts, reasons=None, *, illustration=None):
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
        # Only a specific non-text fragment independently checked in this
        # exact image can be excluded from the unit regex. The full content
        # and all other checks (including the adjacent digit) are preserved.
        checked=[word for word in tokens if word is not illustration]
        issue=price_evidence(checked,box,'1.60.0')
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


def unit_context(frame, words, hit, read):
    """Do the digits and the suspected unit actually form one price?
    Only bounded counts and shape flags are retained. This output cannot
    override price_evidence, even when the enlarged readings disagree.
    """
    token,_,rect=hit
    x,y,w,h=rect
    neighbors=[(t,c,b) for t,c,b in words if re.search('[0-9]',t) and overlaps(b,rect,110,32)]
    inline=[(t,c,b) for t,c,b in neighbors if
            (b==rect or (2*abs(2*b[1]+b[3]-2*y-h)<=max(b[3],h) and
             b[3]<=h*2 and h<=b[3]*2 and max(x-b[0]-b[2],b[0]-x-w)<=max(18,h)))]
    # Look specifically at the baseline and the glyph rather than the
    # larger illustration. The context pass is kept separate.
    narrow=frame[max(0,y-6):y+h+6,max(0,x-9):x+w+9]
    gray=cv.cvtColor(narrow,cv.COLOR_BGR2GRAY)
    gray=cv.resize(gray,None,fx=3,fy=3,interpolation=cv.INTER_CUBIC)
    ink=cv.threshold(gray,0,255,cv.THRESH_BINARY|cv.THRESH_OTSU)[1]
    white=cv.resize(255-cv.inRange(narrow,(180,180,180),(255,255,255)),None,fx=3,fy=3,
                    interpolation=cv.INTER_NEAREST)
    extra=repeat=numbers=0
    for plane in (gray,ink,white):
        padded=cv.copyMakeBorder(plane,24,24,24,24,cv.BORDER_CONSTANT,value=int(np.median(plane)))
        details,parts=read(cv.imencode('.png',padded)[1].tobytes(),7)
        text=' '.join(p[0] for p in parts)
        extra+=int(any(p[1]>=60 for p in parts))
        repeat+=int(bool(details['tags']) or bool(re.search(UNITS,text)) or
                    any(re.search(pattern,text) for pattern in MONEY))
        numbers+=int(bool(re.search(r'[0-9]',text)))
    return [int(bool(re.search(r'[0-9]',token))),min(30,len(neighbors)),min(30,len(inline)),
            min(100,max([c for _,c,_ in neighbors] or [0])),
            int(bool(neighbors) and all(t in ('1.60.0','v1.60.0') for t,_,_ in neighbors)),
            int(len(token)==1),int(w>2*h or h>2*w or max(w,h)>72),
            int(y>=1120 or y+h<=135),extra,repeat,numbers]


def scan_unit(frame, layouts, box, read, *, context=False):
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
    result=[category,min(100,confidence),min(20,len(hits)),location,adjacent,readable,votes,digits]
    if context:
        result.extend(unit_context(frame,words,(token,confidence,rect),read))
    return result


def separate_number(frame, layouts, box, scan, read):
    """Disambiguate only background artwork, far outside the target.
    Never accept a number, amount, aligned pair, ordinary-sized glyph,
    repeated marker, label or unsupported crop as a decorative match.
    """
    if not (len(scan)==19 and scan[0]==1 and scan[1]<80 and scan[2:5]==[1,0,1] and
            scan[5]>=1 and scan[6:11]==[0,0,0,1,0] and scan[12:16]==[0,1,1,0] and
            scan[16]>=1 and not any(scan[17:])):
        return
    words=[word for _,tokens in layouts for word in tokens]
    hits=[word for word in words if re.search(UNITS,word[0])]
    if len(hits)!=1 or not re.fullmatch(r'[₹₩₽¢₫₱฿￥]',hits[0][0]):
        return
    mark=hits[0]
    rect=mark[2]
    numbers=[w for w in words if re.search('[0-9]',w[0]) and overlaps(w[2],rect,110,32)]
    if len(numbers)!=1:
        return
    value,_,area=numbers[0]
    x,y,w,h=area
    if not (0<=x<x+w<=720 and 0<=y<y+h<=1280):
        return
    if not (0<x<x+w<720 and 0<y<y+h<1280 and w<=270 and h<=170):
        # A clipped OCR region is not a reliable line crop. Assess the
        # actual image at two page layouts without releasing the hold.
        part=frame[max(0,y-16):y+h+16,max(0,x-38):x+w+38]
        gray=cv.cvtColor(part,cv.COLOR_BGR2GRAY)
        scale=min(2,960/max(gray.shape))
        gray=cv.resize(gray,None,fx=scale,fy=scale,interpolation=cv.INTER_CUBIC)
        ok=number=guard=0
        for mode in (11,6):
            info,items=read(cv.imencode('.png',gray)[1].tobytes(),mode)
            text=' '.join(item[0] for item in items)
            ok+=int(any(c>=55 for t,c,b in items))
            number+=int(bool(re.search(r'[0-9]',text)))
            guard+=int(bool(set(info['tags'])-{'play'}) or bool(re.search(UNITS,text)) or
                       any(re.search(pattern,text) for pattern in MONEY+EXCLUDE))
        scan.extend([int(x==0 or x+w==720),int(y==0 or y+h==1280),int(w>270),int(h>170),
                     int(overlaps(area,box,80,40)),int(bool(re.search('[a-z]',value))),
                     int(bool(re.search(r'[0-9]{2}|[0-9][.,]|[.,][0-9]',value))),
                     ok,number,guard])
        return
    # Inspect the other OCR token on its own baseline. An independently
    # legible number, unit, sensitive word or price is still a hard stop.
    patch=frame[max(0,y-14):y+h+14,max(0,x-42):x+w+42]
    gray=cv.resize(cv.cvtColor(patch,cv.COLOR_BGR2GRAY),None,fx=3,fy=3,interpolation=cv.INTER_CUBIC)
    ink=cv.threshold(gray,0,255,cv.THRESH_BINARY|cv.THRESH_OTSU)[1]
    seen=digits=guards=0
    for source in (gray,ink):
        details,items=read(cv.imencode('.png',source)[1].tobytes(),7)
        line=' '.join(t for t,_,_ in items)
        seen+=int(any(c>=50 for t,c,b in items))
        digits+=int(bool(re.search(r'[0-9]',line)))
        guards+=int(bool(details['tags']) or bool(re.search(UNITS,line)) or
                    any(re.search(pattern,line) for pattern in MONEY+EXCLUDE))
    pure=not re.search('[a-z]',value) or bool(re.search(r'[0-9]{2}|[0-9][.,]|[.,][0-9]|[$€£¥]',value))
    near=overlaps(area,box,90,64)
    scan.extend([int(pure),int(near),seen,digits,guards])
    if not (pure or near or digits or guards) and seen:
        return mark


def identify(frame, raw, read=notice.run, reasons=None, scan=None):
    layouts = []

    def collect(data, mode):
        answer = read(data, mode)
        if data is raw:
            layouts.append(answer)
        return answer

    p, box = notice.page(frame, raw, collect)
    checks=[]
    result = qualify(p, box, layouts, checks)
    if checks==['charge-unit'] and result=='price':
        detail=scan_unit(frame,layouts,box,read,context=True)
        if detail:
            fragment=separate_number(frame,layouts,box,detail,read)
            if fragment is not None:
                checks.clear()
                result=qualify(p,box,layouts,checks,illustration=fragment)
            if scan is not None and result=='price' and checks==['charge-unit']:
                # Mark this examination complete even when no independent
                # number region was safe to examine. Do not prioritize it again.
                if len(detail)==19:
                    detail.append(0)
                scan.extend(detail)
    if reasons is not None:
        reasons.extend(checks)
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
        if len(scan) in (8,19,20,24,29) and result['stage']=='price':
            result['scan']=scan
        if reasons and result['stage'] != 'matched':
            result['note'] = reasons[0]
        print(json.dumps(result, separators=(',', ':')))
    except Exception as error:
        issue = 'image' if isinstance(error, (ValueError, cv.error, struct.error)) else 'reader'
        print(json.dumps({'stage': 'unavailable', 'note': issue}))
