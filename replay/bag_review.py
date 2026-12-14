"""Read-only measurements of the second tutorial, no images or text in the output."""
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess
import sys

import cv2 as cv
import numpy as np


def score(area, icon):
    return int(round(100 * cv.minMaxLoc(cv.matchTemplate(area, icon, cv.TM_CCOEFF_NORMED))[1]))


def match_preview(frame, previous):
    # Compare against the preview strip below the board in the reviewed clip.
    # The strip is smaller than the piece and dimmed during the tutorial.
    target = frame[703:783, 320:400]
    def best(center):
        tile = previous[1186:1228, center-18:center+18]
        return max(score(target, cv.resize(tile, None, fx=i/20, fy=i/20, interpolation=cv.INTER_LINEAR))
                   for i in range(19, 36))
    return best(240), best(386)


def labels(image):
    # Only whitelist a level or a predefined tutorial concept. Never return OCR.
    src = cv.resize(image, None, fx=3, fy=3, interpolation=cv.INTER_CUBIC)
    _, mask = cv.threshold(src, 0, 255, cv.THRESH_BINARY | cv.THRESH_OTSU)
    result = []
    for pixels, mode in [(src, '6'), (mask, '11')]:
        raw = subprocess.run(['/usr/bin/tesseract','stdin','stdout','--psm',mode,'-l','eng'],
                             input=cv.imencode('.png', pixels)[1].tobytes(),
                             stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                             timeout=5, check=True).stdout.decode('utf-8','ignore')
        result.append(' '.join(raw.lower().split()))
    return result


def classify(title, hint):
    if len(title)!=2 or len(hint)!=2:
        raise ValueError('Expected two readings')
    title = [s.lower() for s in title]
    hint = [s.lower() for s in hint]
    levels = [re.findall(r'\b(?:lv|level)[. ]*([1234])\b', x) for x in title]
    level = int(levels[0][0]) if levels[0] == levels[1] and len(levels[0]) == 1 else None
    cues = {'old':'merge the opened box', 'same':'same item', 'produce':'produce',
            'tap':'tap', 'merge':'merge', 'bag':'bag','order':'order','drag':'drag',
            'more':'more', 'collect':'collect', 'next':'next', 'food':'food', 'box':'box'}
    seen = [k for k,phrase in cues.items() if all(phrase in s for s in hint)]
    words = [re.sub('[^a-z]+',' ', s).strip() for s in hint]
    if all(s == 'merge items next to the boxes to open them' for s in words):
        seen.append('adjacent-boxes')
    return {'level':level, 'cues':seen}


def measure(pixels, ref):
    if pixels.shape != (1280,720,3) or ref.shape != pixels.shape:
        raise ValueError('Unexpected dimensions')
    current = cv.cvtColor(pixels,cv.COLOR_BGR2GRAY)
    before = cv.cvtColor(ref,cv.COLOR_BGR2GRAY)
    old, upgrade = match_preview(current,before)
    def same(y1,y2,x1,x2):
        return score(current[y1:y2,x1:x2],before[y1:y2,x1:x2])
    src = pixels[727:757,264:294].astype(np.float32)
    # A uniform, cool grey board square can also occur under the dim overlay.
    avg = src.mean(axis=(0,1))
    uniform = bool(src.std(axis=(0,1)).max() < 7)
    vacant = uniform and any(np.abs(avg - np.array([225,219,207])*scale).max()<10
                             for scale in (1,0.3,0.32,0.35))
    # The next guide highlights the fourth and fifth tiles. An animated hand
    # can obscure one of the icons, so this only measures lit backgrounds.
    lit = all(current[708:777, x-34:x+35].mean()>135 for x in (360,441))
    return dict(nextLit=bool(lit),hud=[same(47,69,x,x+w) for x,w in [(166,46),(316,20),(443,36)]],
                dialog=same(565,647,291,637), title=same(1135,1165,173,390),
                source=same(714,772,250,308), target=same(714,772,331,389),
                uniform=uniform, vacant=vacant, preview=[old,upgrade])


def reference(path, digest):
    if path.is_symlink() or path.stat().st_size > 12*1024**2 or sha256(path.read_bytes()).hexdigest()!=digest:
        raise ValueError('Clip not reviewed')
    cap = cv.VideoCapture(str(path),cv.CAP_FFMPEG)
    try:
        for _ in range(2000):
            ok, ref = cap.read()
            if not ok:
                raise ValueError('Incomplete reference')
            if cap.get(cv.CAP_PROP_POS_MSEC) >= 7800:
                break
        else:
            raise ValueError('Calibration failed')
    finally:
        cap.release()
    return ref


def main(path, digest):
    ref = reference(path, digest)
    raw = sys.stdin.buffer.read(10*1024**2+1)
    if len(raw)>10*1024**2 or raw[:8]!=b'\x89PNG\r\n\x1a\n':
        raise ValueError('Invalid frame')
    frame = cv.imdecode(np.frombuffer(raw,np.uint8),cv.IMREAD_COLOR)
    result = measure(frame,ref)
    if min(result['hud']) < 92:
        raise ValueError('Header not recognized')
    gray = cv.cvtColor(frame,cv.COLOR_BGR2GRAY)
    result.update(classify(labels(gray[1132:1168,166:392]),labels(gray[538:620,289:639])))
    print(json.dumps(result,separators=(',',':')))


if __name__ == '__main__':
    cv.setNumThreads(1)
    main(Path('recording/merge1.mp4'),sys.argv[1])
