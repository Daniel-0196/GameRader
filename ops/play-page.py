#!/usr/bin/env python3
"""Pure UIAutomator XML check. Caller pins and verifies the package URI and foreground."""
import json
import re
import sys
import xml.etree.ElementTree as ET

APPS = {
    'gossip': (('Gossip Harbor: Merge & Story', 'Gossip Harbor®: Merge & Story'), 'Microfun Limited'),
    'tasty': (('Tasty Travels: Merge Game',), 'Century Games PTE. LTD.'),
    'travel': (('Travel Town - Merge Adventure',), 'Magmatic Games!'),
    'foodstars': (('Foodstars: Merge & Cook',), 'Happibits Game'),
}
LIMIT = 1 << 20
RECT = re.compile(r'\[(\d{1,4}),(\d{1,4})\]\[(\d{1,4}),(\d{1,4})\]', re.ASCII)
OVERLAY = re.compile(r'popup|dialog|bottom.?sheet|overlay|alert|buttonPanel|EditText|WebView|android:id/button\d', re.I)
BLOCK = re.compile(
    r'[$€£¥￥₹₩₽₫₺฿₱₦₪₴]|\b(?:USD|HKD|CAD|AUD|EUR|GBP|CNY|JPY|INR|SGD)\b|\b\d+[.,]\d{2}\b|'
    r'\b(?:pay(?:ment|ments)?|billing|buy|purchase[sd]?|subscribe|subscription|free trial|play pass|'
    r'sign[ -]?in|log[ -]?in|account[s]?|password|passkey|pin|verif\w+|authenticat\w+|captcha|'
    r'confirm\w*|permission[s]?|terms|accept|agree|cancel|approve|redeem|pre-register|'
    r'sponsored|search results|choose a device|select a device)\b|'
    r'^(?:continue|next|skip|not now|try again|allow|deny|ok|yes|no|close|dismiss|open|uninstall|update|enable|play)$|'
    r'支付|付款|订阅|购买|付费|登录|账号|帐号|密码|验证|确认|同意|許可|驗證|賬戶|登入|購買', re.I)
DISCLOSURE = re.compile(r'(?:Contains ads\s*[·•,]\s*)?In[-‑ ]app purchases', re.I)
BUTTONS = {'android.widget.' + c for c in ('Button', 'TextView', 'LinearLayout', 'FrameLayout', 'RelativeLayout')}
BUTTONS.update({'android.view.View', 'android.view.ViewGroup'})


def fail(code):
    return {'status': code}


# Diagnostics run only AFTER the unchanged blocking decision. Priority is
# deterministic even when a dialog exposes several labels in different nodes.
ACCOUNT = re.compile(r'\b(?:sign[ -]?in|log[ -]?in|account[s]?|password|passkey|pin|verif\w+|authenticat\w+|captcha)\b|登录|账号|帐号|密码|验证|驗證|賬戶|登入', re.I)
SUBSCRIPTION = re.compile(r'\b(?:subscribe|subscription|free trial|play pass)\b|订阅', re.I)
PAYMENT = re.compile(r'[$€£¥￥₹₩₽₫₺฿₱₦₪₴]|\b(?:USD|HKD|CAD|AUD|EUR|GBP|CNY|JPY|INR|SGD|pay(?:ment|ments)?|billing|buy|purchase[sd]?|redeem)\b|\b\d+[.,]\d{2}\b|支付|付款|购买|付费|購買', re.I)
SAFETY = re.compile(r'\b(?:confirm\w*|permission[s]?|terms|accept|agree|approve|allow|deny)\b|确认|同意|許可', re.I)
PRIORITY = ('account', 'subscription', 'payment', 'safety', 'overlay', 'disclosure', 'other')


def blocked(nodes):
    categories = {'other'}
    for n in nodes:
        if n.get('password') == 'true':
            categories.add('account')
        if OVERLAY.search(n.get('class', '') + ' ' + n.get('resource-id', '')):
            categories.add('overlay')
        for key in ('text', 'content-desc', 'hint'):
            word = ' '.join(n.get(key, '').split())
            if not BLOCK.search(word) or DISCLOSURE.fullmatch(word):
                continue
            # A longer disclosure stays blocked. Do not mislabel it as an
            # actual purchase unless the remaining words contain a payment cue.
            rest = DISCLOSURE.sub(' ', word)
            if word != rest:
                categories.add('disclosure')
            for tag, pattern in (('account', ACCOUNT), ('subscription', SUBSCRIPTION),
                                 ('payment', PAYMENT), ('safety', SAFETY)):
                if pattern.search(rest):
                    categories.add(tag)
    return {'status': 'blocked', 'detail': next(tag for tag in PRIORITY if tag in categories)}


def rect(node):
    m = RECT.fullmatch(node.get('bounds', ''))
    if not m:
        raise ValueError()
    l, t, r, b = map(int, m.groups())
    if not (l <= r <= 720 and t <= b <= 1280):
        raise ValueError()
    return l, t, r, b


def contains(box, x, y):
    l, t, r, b = box
    return l <= x < r and t <= y < b


def compact_listing(game, nodes, boxes):
    # A separate observed Google Play layout, with one install control whose
    # semantics are repeated on the Compose container and text. A full-screen
    # page, search result or second clickable install must not use this rule.
    parents = {c:p for p in nodes for c in p}
    def chain(n):
        result = [n]
        while n in parents:
            n = parents[n]
            result.append(n)
        return result
    titles, publisher = APPS[game]
    labels = {n: {' '.join(n.get(k, '').split()) for k in ('text', 'content-desc', 'hint')} - {''} for n in nodes}
    def matching(fn):
        return [n for n in nodes if any(fn(w) for w in labels[n])]
    for n, words in labels.items():
        if n.get('password')=='true' or OVERLAY.search(n.get('class','')+' '+n.get('resource-id','')):
            return blocked(nodes)
        if any(BLOCK.search(w) and w.lower()!='close' and not DISCLOSURE.fullmatch(w) for w in words):
            return blocked(nodes)
    title = matching(lambda w:w in titles)
    dev = matching(lambda w:w==publisher)
    install = matching(lambda w:w=='Install')
    close = matching(lambda w:w.lower()=='close')
    reviews = matching(lambda w:re.search(r'\breviews\b',w,re.I))
    disclosure = matching(DISCLOSURE.fullmatch)
    if len(title)!=1 or len(dev)!=1 or title[0] is dev[0]:
        return fail('identity')
    if not 1<=len(install)<=2 or len(close)!=1 or not disclosure or not reviews:
        return fail('metadata')
    paths = [chain(n) for n in install]
    owners = [[n for n in path if n.get('clickable')=='true'] for path in paths]
    if any(len(group)!=1 for group in owners) or len({group[0] for group in owners})!=1:
        return fail('ambiguous')
    button=owners[0][0]
    if button.get('class') not in BUTTONS or any(button.get(k)=='true' for k in ('checkable','scrollable','long-clickable')):
        return fail('button')
    l,t,r,b=boxes[button]
    x,y=(l+r)//2,(t+b)//2
    if not (630<=r-l<=660 and 64<=b-t<=84 and 345<=x<=375 and 520<=t and b<=1128):
        return fail('size')
    if any(n.get('enabled')!='true' or n.get('visible-to-user')=='false' for path in paths+[chain(title[0]),chain(dev[0])] for n in path):
        return fail('button')
    if any(not contains(boxes[n],x,y) for path in paths for n in path):
        return fail('bounds')
    a,h,c,d=boxes[title[0]]
    e,f,g,j=boxes[dev[0]]
    if not (260<=h<d<=t and 85<=c-a and 50<=g-e and h-10<=f<j<=t and t-j<=400 and t-h<=520):
        return fail('layout')
    if not any(h<=boxes[n][1]<b for n in disclosure) or not any(h<=boxes[n][1]<b for n in reviews):
        return fail('detail')
    if any(n in chain(button) or contains(boxes[n],x,y) for n in close):
        return fail('obscured')
    subtree=set(button.iter())
    if any(labels[n]-{'Install'} or (n is not button and n.get('clickable')=='true') for n in subtree):
        return fail('button')
    if any(n not in chain(button) and n not in subtree and contains(boxes[n],x,y) for n in nodes):
        return fail('obscured')
    return {'status':'ready','x':x,'y':y}


def classify(game, data):
    if game not in APPS:
        return fail('unknown-game')
    if len(data) > LIMIT or b'<!' in data or b'\0' in data:
        return fail('invalid-xml')
    root = ET.fromstring(data.decode('utf-8'))
    if root.tag != 'hierarchy' or root.get('rotation') != '0' or len(root) != 1:
        return fail('window')
    nodes = list(root[0].iter())
    if len(nodes) > 3000 or any(n.tag != 'node' or (n.text or '').strip() or (n.tail or '').strip() for n in nodes):
        return fail('invalid-xml')
    if any(n.get('package') != 'com.android.vending' for n in nodes):
        return fail('package')
    boxes = {n: rect(n) for n in nodes}
    if boxes[root[0]] == (0, 0, 720, 1208):
        if any(box[3]>1208 for box in boxes.values()):
            return fail('window')
        return compact_listing(game, nodes, boxes)
    if boxes[root[0]] != (0, 0, 720, 1280):
        return fail('window')
    parents = {c: p for p in nodes for c in p}
    titles, developer = APPS[game]
    title_nodes, dev_nodes, installs = [], [], []
    labels = {}
    for n in nodes:
        if OVERLAY.search(n.get('class', '') + ' ' + n.get('resource-id', '')) or n.get('password') == 'true':
            return blocked(nodes)
        words = {' '.join(n.get(k, '').split()) for k in ('text', 'content-desc', 'hint')} - {''}
        labels[n] = words
        if any(BLOCK.search(s) and not DISCLOSURE.fullmatch(s) for s in words):
            return blocked(nodes)
        if any(s in titles for s in words):
            title_nodes.append(n)
        if developer in words:
            dev_nodes.append(n)
        if 'Install' in words:
            installs.append(n)
    if len(title_nodes) != 1:
        return fail('title')
    if len(dev_nodes) != 1:
        return fail('developer')
    if len(installs) != 1:
        return fail('install')

    def path(n):
        chain = [n]
        while n in parents:
            n = parents[n]
            chain.append(n)
        return chain

    title, dev, label = title_nodes[0], dev_nodes[0], installs[0]
    chain = path(label)
    # Compose frequently puts the semantics on a child TextView and the click on a View.
    buttons = [n for n in chain if n.get('clickable') == 'true']
    if len(buttons) != 1:
        return fail('button')
    button = buttons[0]
    if button.get('class') not in BUTTONS or any(button.get(k) == 'true' for k in ('checkable', 'scrollable', 'long-clickable')):
        return fail('button')
    if any(n.get('enabled') != 'true' or n.get('visible-to-user') == 'false'
           for n in set(chain + path(title) + path(dev))):
        return fail('button')
    subtree = set(button.iter())
    if any(labels[n] - {'Install'} or (n is not button and n.get('clickable') == 'true') for n in subtree):
        return fail('button')
    l, t, r, b = boxes[button]
    x, y = (l + r) // 2, (t + b) // 2
    a, h, c, d = boxes[title]
    e, f, g, j = boxes[dev]
    if not (50 <= h < d <= 440 and 90 <= c - a and abs(e - a) <= 120 and
            d - 20 <= f < j <= t and g - e >= 55 and t - j <= 460 and
            240 <= y <= 900 and 180 <= x <= 540 and r - l >= 170 and 42 <= b - t <= 170):
        return fail('layout')
    if not all(contains(boxes[n], x, y) for n in chain):
        return fail('layout')
    # Any unrelated view covering the target, even a non-clickable mask, is ambiguous.
    if any(contains(boxes[n], x, y) for n in nodes if n not in chain and n not in subtree):
        return fail('obscured')
    if any(contains(boxes[n], x, y) and (labels[n] or n.get('focusable') == 'true')
           for n in subtree if n not in chain):
        return fail('obscured')
    # Exclude search/list cards with the same name, developer and action.
    metadata = [s.lower() for n in nodes if j <= boxes[n][1] < t for s in labels[n]]
    detail = any(s.lower() in {'about this game', 'data safety', 'ratings and reviews', "what's new"}
                 for n in nodes if boxes[n][1] >= b for s in labels[n])
    stats = ' '.join(metadata)
    if not detail and not (re.search(r'\bdownloads\b', stats) and re.search(r'\breviews\b', stats)):
        return fail('detail')
    return {'status': 'ready', 'x': x, 'y': y}


def check(game, data):
    try:
        return classify(game, data)
    except Exception:
        return fail('invalid-xml')


def structure(nodes, labels, titles, publisher):
    # For installer layout regression checks only. Integer classes and sizes
    # are bounded. No coordinates, accessibility strings, or resource IDs.
    parents = {c:p for p in nodes for c in p}
    def path(n):
        chain = [n]
        while n in parents:
            n = parents[n]
            chain.append(n)
        return chain
    title = next(n for n in nodes if set(titles) & labels[n])
    dev = next(n for n in nodes if publisher in labels[n])
    def size(n):
        l, t, r, b = rect(n)
        return [t//100, r-l, b-t]
    flags = set()
    buttons, clicks = [], []
    for n, words in labels.items():
        for s in words:
            key = s.lower()
            if re.search(r'\bdownloads\b', key):
                flags.add('downloads')
            if re.search(r'\breviews\b', key):
                flags.add('reviews')
            if DISCLOSURE.fullmatch(s):
                flags.add('disclosure')
            elif BLOCK.search(s):
                if key in ('open','play','close','dismiss','update','sponsored','enable','skip','continue',
                           'uninstall','cancel','ok','try again','not now'):
                    flags.add(key)
                elif 'sponsored' in key:
                    flags.add('ad-section')
                else:
                    flags.add('other')
        if 'Install' not in words:
            continue
        targets = [o for o in path(n) if o.get('clickable')=='true']
        item = targets[0] if targets else n
        if targets:
            clicks.append(item)
        common = next(p for p in path(item) if p in path(title) and p in path(dev))
        buttons.append([*size(item),len(targets),int(item.get('class') in BUTTONS),
                        int(item.get('enabled')=='true'),sum('Install' in labels[o] for o in common.iter()),
                        int(rect(dev)[3] <= rect(item)[1]), int(all(not labels[o]-{'Install'} for o in item.iter()))])
    return {'labels': [size(title),size(dev)],'groups':buttons,'owners':len(set(clicks)),'flags':sorted(flags)}


def unavailable_reasons(labels):
    # Read-only diagnostics. Do not send page text, arbitrary token counts
    # or suggestions for a different install target.
    reasons=set()
    patterns={
        'incompatible':r"\bincompatible\b|(?:not|isn't|aren't|isn.t) compatible|(?:won't|won.t|will not|doesn't|doesn.t|does not|cannot|can't|can.t) (?:work|run|support|be installed).*device|not (?:available|supported) (?:for|on) (?:your|this|any of your) device|device (?:is not|isn.t) supported|made for an older version",
        'region':r"\b(?:country|region|location)\b",
        'device':r"\bdevices?\b",
        'offline':r"\boffline\b|connection|connect to|try again",
        'unavailable':r"\bunavailable\b|not available|isn.t available|no longer available",
        'age':r"parental|age restriction|under [0-9]+|not old enough",
        'install-label':r"\binstall\b",
        'storage':r"free up|storage|not enough space",
        'more-info':r"learn more|more details|see details|more info",
        'wait':r"\bcoming soon\b|\bwaitlist\b|pre-register",
        'play-games':r"play games|try now|instant play",
        'open':r"^(play|open)$",
    }
    for group in labels.values():
        for s in group:
            for code,rx in patterns.items():
                if re.search(rx,s,re.I):
                    reasons.add(code)
    return sorted(reasons)


def explain(game, data):
    """Read-only shape summary. Never include markup, labels, account fields or a tap point."""
    try:
        decoded = check(game, data)
        info = {'verdict': decoded['status']}
        if info['verdict'] in ('invalid-xml', 'unknown-game', 'package'):
            return info
        root = ET.fromstring(data.decode('utf-8'))
        if root.tag != 'hierarchy' or root.get('rotation') != '0' or len(root) != 1:
            return {'verdict': 'unsupported-window'}
        nodes = list(root[0].iter())
        if len(nodes) > 3000 or any(n.tag != 'node' or n.get('package') != 'com.android.vending' for n in nodes):
            return {'verdict': 'package'}
        info['window'] = rect(root[0])
        titles, publisher = APPS[game]
        labels = {n: {' '.join(n.get(k, '').split()) for k in ('text', 'content-desc', 'hint')} - {''} for n in nodes}
        info['titles'] = sum(any(s in titles for s in words) for words in labels.values())
        info['publishers'] = sum(publisher in words for words in labels.values())
        info['installs'] = sum('Install' in words for words in labels.values())
        info['hasDetails'] = any(s.lower() in ('about this game', 'data safety', 'ratings and reviews', "what's new") for words in labels.values() for s in words)
        blockers = set()
        for n, words in labels.items():
            if (OVERLAY.search(n.get('class', '') + ' ' + n.get('resource-id', '')) or
                    n.get('password') == 'true' or any(BLOCK.search(s) and not DISCLOSURE.fullmatch(s) for s in words)):
                blockers.add(blocked([n])['detail'])
        info['guards'] = sorted(blockers)
        if info['titles']==info['publishers']==1 and info['installs']==0 and blockers <= {'other','disclosure'}:
            info['reasons']=unavailable_reasons(labels)
        # Informational only. Do not use the classification of this line in
        # the button safety check, which still rejects "verified".
        accounts = {s for group in labels.values() for s in group if ACCOUNT.search(s)}
        if ('account' in blockers and accounts and not any(n.get('password')=='true' for n in nodes)
                and all(re.fullmatch(r'Verified by (?:Google )?Play Protect',s,re.I) for s in accounts)):
            info['protect'] = True
        # Post-click hints are diagnostic only. They can never authorize
        # navigation, another input or a successful installation receipt.
        if (info['titles']==1 and info['installs']==0 and
                blockers <= ({'other','disclosure','account'} if info.get('protect') else {'other','disclosure'})):
            words = {s.casefold() for group in labels.values() for s in group}
            if any(re.fullmatch(r'installing[.\u2026 ]*',s) for s in words):
                info['transfer']='installing'
            elif any(re.fullmatch(r'(?:pending|waiting for (?:wi-fi|wifi|download))[.\u2026 ]*',s) for s in words):
                info['transfer']='waiting'
            elif 'cancel' in words and any(re.match(r'^(?:downloading\b|\d{1,3}[%](?:\s+of\b|$))',s) for s in words):
                info['transfer']='downloading'
            elif 'try again' in words or 'retry' in words:
                info['transfer']='retry'
            elif 'open' in words or 'play' in words:
                info['transfer']='open'
        if (blockers <= {'other','disclosure'} and info['titles']==info['publishers']==1 and
                1 <= info['installs'] <= 3):
            info.update(structure(nodes, labels, titles, publisher))
        return info
    except Exception:
        return {'verdict': 'invalid-xml'}


if __name__ == '__main__':
    data = sys.stdin.buffer.read(LIMIT + 1)
    if len(sys.argv) == 3 and sys.argv[2] == '--explain':
        result = explain(sys.argv[1], data)
    else:
        result = check(sys.argv[1], data) if len(sys.argv) == 2 else fail('unknown-game')
    print(json.dumps(result, separators=(',', ':')))
