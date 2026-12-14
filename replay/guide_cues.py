"""Read-only English tutorial cues from two independent OCR passes on a hint.
Neither a phase nor a cost authorizes input. Never return the recognized text.
"""
import re
import unicodedata


_ADJACENT = 'merge items next to the boxes to open them'
# Match a cost or risk in *either* pass, before discarding punctuation.
_GUARDS = [
    ('sensitive', re.compile(
        r'[@]|\d{5}|https?:|www\.|\b(?:account|password|log[ -]?in|sign[ -]?(?:up|in)|'
        r'google|register|consent|terms|agree|privacy|verification|verify|captcha|security|'
        r'warning|restricted|blocked|banned|suspended|profile|email|uid|player id|'
        r'pay(?:ment)?|buy|purchase|billing|order confirmation|checkout|shop|wallet|'
        r'subscribe|subscription|recharge|ads?|advertisement|watch a video)\b|'
        r'封禁|账号|登录|验证|协议|隐私|购买|支付|充值|广告')),
    ('premium', re.compile(
        r'[$€£¥₹💎♦♢◆🔹🔷]|\b(?:diamond|gem|jewel|crystal|coin|token|ruby|rubie)s?\b|'
        r'\b(?:gold|premium|usd|eur|cny|hkd|rmb)\b|钻石|宝石|金币')),
    ('energy', re.compile(
        r'[⚡🔋]|\b(?:energy|stamina|power|lightning|refill|bolt)s?\b|体力|闪电|能量')),
    ('unknown', re.compile(
        r'\b(?:loading|update|download|connecting|retry|try again|costs?|spend|'
        r'consume|confirm|sell|delete|discard)\b|消耗|出售|删除|确认')),
]

_PHASES = {
    'generator': re.compile(r'\b(?:generators?|producers?|produce|generate|'
                            r'(?:tap|touch|click) (?:the |this )?(?:paper )?bag)\b'),
    'order': re.compile(r'\b(?:orders?|customers?|submit|deliver|serve)\b'),
    'other-merge': re.compile(r'\b(?:merge|merging|combine|match)\b'),
}
_FREE_GENERATOR = re.compile(
    r'tap (?:the |this )?(?:free (?:generator|producer)|'
    r'(?:generator|producer|(?:paper )?bag) (?:to produce (?:items?|food) )?for free)')


def classify(readings):
    """Return a small vocabulary, requiring agreement for positive evidence."""
    if not isinstance(readings, (list, tuple)) or len(readings) != 2 or any(
            not isinstance(s, str) or len(s) > 8192 for s in readings):
        return {'phase': 'hold', 'cost': 'unknown'}
    raw = [' '.join(unicodedata.normalize('NFKC', s).lower().split()) for s in readings]
    # OCR often joins a quantity and its unit, e.g. 2energy or 10gems.
    scan = [re.sub(r'(?<=\d)(?=[a-z])|(?<=[a-z])(?=\d)', ' ', s) for s in raw]
    for cost, pattern in _GUARDS:
        if any(pattern.search(s) for s in scan):
            return {'phase': 'hold', 'cost': cost}
    # Keep digits, symbols and foreign text. They must break an exact match.
    words = [re.sub(r'[\s.,;:!?。、“”‘’"()\-]+', ' ', s).strip() for s in raw]
    if words == [_ADJACENT, _ADJACENT]:
        return {'phase': 'adjacent-boxes', 'cost': 'free'}
    kinds = [{name for name, pattern in _PHASES.items() if pattern.search(s)} for s in words]
    if kinds[0] != kinds[1] or len(kinds[0]) != 1:
        return {'phase': 'unknown', 'cost': 'unknown'}
    phase = next(iter(kinds[0]))
    free = phase == 'generator' and words[0] == words[1] and _FREE_GENERATOR.fullmatch(words[0])
    return {'phase': phase, 'cost': 'free' if free else 'unknown'}
