"""Classify one redacted entry_screen.examine() result. Never generates input."""
COLORS = {'green', 'blue', 'teal', 'orange', 'yellow', 'purple'}
DOCS = {'terms', 'privacy', 'use', 'legal', 'policy', 'agreement', 'service'}
TERMS = DOCS | {'review', 'button', 'accepted'}
RISK = {'age', 'tracking', 'purchase', 'verify', 'privacy-risk', 'data', 'settings'}
KNOWN = TERMS | RISK | {'play', 'connect', 'loading', 'resource'}
BLOCKED = ('blocked', None)


def require(ok):
    if not ok:
        raise ValueError()


def rect(box):
    x, y, w, h = box
    require(all(type(v) is int for v in box) and 0 <= x < x+w <= 720 and 0 <= y < y+h <= 1280)
    return list(box)


def word(label, name, line_count):
    key, x, y, w, h, confidence, count = label
    require(key == name and type(confidence) is int and 82 <= confidence <= 100)
    require(type(count) is int and count == line_count and w >= 20 and 12 <= h <= 80)
    return rect([x, y, w, h])


def same(a, b):
    # Detections at full scale and after upscaling should coincide in screen coordinates.
    return all(abs(u-v) <= lim for u, v, lim in zip(a, b, (7, 6, 12, 8)))


def inside(a, b):
    x, y, w, h = a
    l, t, width, height = b
    return l+4 <= x and t+3 <= y and x+w <= l+width-4 and y+h <= t+height-3


def center(a, b):
    x, y, w, h = a
    l, t, width, height = b
    return abs(x + w/2 - l - width/2) <= width*.14 and abs(y + h/2 - t - height/2) <= height*.19


def interface(summary):
    boxes = summary['buttons']
    require(type(boxes) is list and len(boxes) <= 12)
    eligible = []
    for box in boxes:
        x, y, w, h, color = box
        rect(box[:4])
        require(color in COLORS | {'red', 'grey'})
        # Match entry_screen.examine's two region passes per eligible button.
        if 480 < y < 1180 and 145 <= w <= 620 and h >= 48:
            eligible.append(box)
    require(type(summary['detail']) is list and len(summary['detail']) == 2 * min(2, len(eligible)))
    if len(eligible) == 1:
        x, y, w, h = eligible[0][:4]
        for box in boxes:
            if box is eligible[0]:
                continue
            a, b, c, d = box[:4]
            require(x+w <= a or a+c <= x or y+h <= b or b+d <= y)
    return eligible


def consent(layouts, flags, buttons, detail):
    docs = flags[0] & DOCS
    require(docs == flags[1] & DOCS and {'terms', 'privacy'} <= docs)
    require(all(f <= TERMS for f in flags))
    require(all(4 <= p['words'] <= 100 and len(p['labels']) <= 1 for p in layouts))
    labels = [p['labels'][0] for p in layouts if p['labels']]
    require(labels and labels[0][0] in ('agree', 'accept'))
    key = labels[0][0]
    if len(labels) == 1:
        # Narrow recovery only for matching Terms of Use + Privacy Notice pages.
        require(key == 'agree' and docs == {'terms', 'use', 'privacy', 'legal'})
        require(all(p['documents'] is True and 5 <= p['words'] <= 8 for p in layouts))
        require(flags[0] - {'accepted'} == flags[1] - {'accepted'} == docs)
    require(all(('accepted' in f) == bool(p['labels']) for p, f in zip(layouts, flags)))
    text = word(labels[0], key, 1)
    require(all(same(text, word(label, key, 1)) for label in labels))
    require(len(buttons) == 1 and buttons[0][-1] in COLORS)
    box = buttons[0][:4]
    require(inside(text, box) and center(text, box))
    # Both grayscale and isolated white-letter passes must independently agree.
    for count, items, extra in detail:
        require(type(count) is int and 1 <= count <= 3 and len(items) == 1)
        require(extra is False)
        observed = word(items[0], key, count)
        require(same(text, observed) and inside(observed, box) and center(observed, box))
    return 'terms', box


def google(layouts, flags, buttons, detail):
    require(all(f == {'connect'} for f in flags))
    require(all(p['words'] == 4 and len(p['labels']) == 1 for p in layouts))
    a, b = [word(p['labels'][0], 'sign', 4) for p in layouts]
    require(same(a, b) and len(buttons) == 1 and buttons[0][-1] in {'blue', 'teal', 'green'})
    box = buttons[0][:4]
    require(inside(a, box) and inside(b, box))
    require(box[0]+.07*box[2] <= a[0] < box[0]+.49*box[2])
    require(abs(a[1]+a[3]/2-box[1]-box[3]/2) <= .19*box[3])
    for count, labels, extra in detail:
        require(count == 4 and len(labels) == 1 and extra is True)
        require(same(a, word(labels[0], 'sign', 4)))
    return 'google-login', box


def story(layouts, flags, buttons):
    require(all(f == {'play'} for f in flags))
    n=layouts[0]['words']
    require(n in (3,4,5))
    lead=layouts[0]['labels'][0][0]
    require(lead in ('tap','touch'))
    spans = []
    for page in layouts:
        require(page['words'] == n and len(page['labels']) == 2)
        a, b = [word(lbl, name, n) for lbl, name in zip(page['labels'], (lead, 'continue'))]
        require(abs(a[1]-b[1]) <= 6 and abs(a[3]-b[3]) <= 8)
        gap=b[0]-a[0]-a[2]
        require((10<=gap<=110 if n==3 else 55<=gap<=300) and a[1] >= 480)
        spans.append(rect([a[0], min(a[1], b[1]), b[0]+b[2]-a[0],
                           max(a[1]+a[3], b[1]+b[3])-min(a[1], b[1])]))
    require(same(*spans) and not buttons)
    return 'story', spans[0]


def candidates(summary):
    """Return (kind, [x,y,width,height] or None). Caller must verify foreground and a second frame."""
    try:
        pages = summary['layouts']
        require(type(pages) is list and len(pages) == 2)
        for p in pages:
            require(type(p['words']) is int and 0 <= p['words'] < 500)
            require(type(p['flags']) is list and type(p['labels']) is list)
            require(p['spend'] is False and type(p['exactGoogle']) is bool and type(p['exactStory']) is bool)
        flags = [set(p['flags']) for p in pages]
        combined = flags[0] | flags[1]
        require(combined <= KNOWN and not combined & RISK)
        buttons = interface(summary)
        login = [p['exactGoogle'] for p in pages]
        scene = [p['exactStory'] for p in pages]
        require(not (any(login) and any(scene)))
        if any(login) or 'connect' in combined:
            require(all(login))
            return google(pages, flags, buttons, summary['detail'])
        if any(scene):
            require(all(scene))
            return story(pages, flags, summary['buttons'])
        if combined & TERMS:
            return consent(pages, flags, buttons, summary['detail'])
        if all('loading' in f and f <= {'loading', 'resource'} for f in flags):
            return 'loading', None
        return 'unknown', None
    except (KeyError, TypeError, ValueError, IndexError):
        return BLOCKED
