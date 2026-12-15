"""Private observations. Only aggregate geometry and cue categories leave this process."""
import json
from pathlib import Path
import sys

import cv2 as cv
import numpy as np

if __package__:
    from .bag_review import labels, measure, score, reference
    from .guide_cues import classify
else:
    from bag_review import labels, measure, score, reference
    from guide_cues import classify


def decode(data):
    if not data.startswith(b'\x89PNG\r\n\x1a\n'):
        raise ValueError()
    frame = cv.imdecode(np.frombuffer(data,np.uint8),cv.IMREAD_COLOR)
    if frame is None or frame.shape!=(1280,720,3):
        raise ValueError()
    return frame


def patch(frame, x):
    return frame[708:777,x-34:x+35]


def empty(frame, x):
    center = frame[727:757,x-15:x+15]
    avg, std = cv.meanStdDev(center)
    return bool(std.max()<7 and any(np.abs(avg.ravel()-np.array([225,219,207])*scale).max()<10
                                    for scale in (1,.3,.32,.35)))


def pattern(frame, ref):
    # Video is subsampled in chroma. Compare text strokes in luminance.
    return score(cv.cvtColor(frame,cv.COLOR_BGR2GRAY),cv.cvtColor(ref,cv.COLOR_BGR2GRAY))


def hud(frame, ref):
    return [pattern(frame[47:69,x:x+w],ref[47:69,x:x+w]) for x,w in ((166,46),(316,20),(443,36))]


def banner(frame):
    return frame[538:620,289:639]


def lit(frame):
    return all(cv.cvtColor(patch(frame,x),cv.COLOR_BGR2GRAY).mean()>135 for x in (360,441))


def opening(frame, ref):
    evidence = measure(frame,ref)
    text = classify(labels(cv.cvtColor(banner(frame),cv.COLOR_BGR2GRAY)))
    ok = (text == {'phase':'adjacent-boxes','cost':'free'} and
          min(evidence['hud'])>=92 and evidence['source']<65 and evidence['target']<70 and
          evidence['title']<85 and evidence['dialog']<85 and evidence['vacant'] and
          evidence['nextLit'] and not empty(frame,360) and not empty(frame,441))
    return dict(ok=bool(ok),**text)


class Adjacent:
    """An OCR-checked reference and a continuously checked short stream."""
    def __init__(self, ref):
        self.ref = ref
        self.previous = None

    def observe(self, frame):
        if (frame.shape != self.ref.shape or not lit(frame) or not empty(frame,279) or
                min(hud(frame,self.ref))<92 or pattern(banner(frame),banner(self.ref))<96 or
                pattern(frame[1135:1165,173:390],self.ref[1135:1165,173:390])<94 or
                empty(frame,360) or empty(frame,441)):
            return {'scene':'outside'}
        pair = frame[705:783,320:481]
        still = self.previous is not None and cv.norm(pair,self.previous,cv.NORM_L1)/pair.size < 6
        self.previous = pair.copy()
        return dict(scene='open',guide='adjacent-boxes',fold=[],empty=[],
                    open=[31] if still else [],socket=[32] if still else [])


def find_hint(gray):
    # Search the play area for one large light tutorial bubble. Do not pass
    # player names, prices, OCR fragments or images to the reporting channel.
    mask = cv.inRange(gray,205,255)
    contours, _ = cv.findContours(mask,cv.RETR_EXTERNAL,cv.CHAIN_APPROX_SIMPLE)
    regions=[]
    for c in contours:
        x,y,w,h = cv.boundingRect(c)
        if 255<=w<=540 and 80<=h<=310 and 110<=y<=1090 and cv.contourArea(c)>.67*w*h:
            regions.append(gray[y+12:y+h-12,x+24:x+w-14])
    if len(regions)!=1:
        return {'phase':'unknown','cost':'unknown'}
    return classify(labels(regions[0]))


def after(frame, before):
    gray=cv.cvtColor(frame,cv.COLOR_BGR2GRAY)
    cues=find_hint(gray)
    if cues['phase']=='hold' and cues['cost']=='sensitive':
        return cues
    return dict(**cues,sourceEmpty=empty(frame,360),
                dialog=score(banner(frame),banner(before)),
                target=score(patch(frame,441),patch(before,441)),
                counters=hud(frame,before))


def status(frame, ref):
    # An earlier video can identify the HUD, not the result of a later input.
    # Only expose what is on screen now. Never recover a lost receipt from it.
    if min(hud(frame, ref)) < 92:
        return {'phase': 'hold', 'cost': 'unknown'}
    return find_hint(cv.cvtColor(frame, cv.COLOR_BGR2GRAY))


def main():
    cv.setNumThreads(1)
    raw=sys.stdin.buffer.read(20*1024**2+1)
    if len(raw)>20*1024**2:
        raise ValueError()
    if sys.argv[1]=='before':
        result=opening(decode(raw),reference(Path('recording/merge1.mp4'),sys.argv[2]))
    elif sys.argv[1]=='status':
        result=status(decode(raw),reference(Path('recording/merge1.mp4'),sys.argv[2]))
    elif sys.argv[1]=='after':
        n=int.from_bytes(raw[:4],'big')
        result=after(decode(raw[4+n:]),decode(raw[4:4+n]))
    else:
        raise ValueError()
    print(json.dumps(result,separators=(',',':')))


if __name__=='__main__':
    main()
