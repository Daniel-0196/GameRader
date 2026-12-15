"""Build a text-masked layout preview in memory. No network, no files."""
import os
from pathlib import Path
import sys

sys.path.insert(0,str(Path(__file__).resolve().parent))
import cv2 as cv
import entry_screen as screen


def masked(frame, pages, regions):
    if (frame.shape!=(1280,720,3) or len(pages)!=2 or not 1<=len(regions)<=120
            or len(regions)!=sum(p['words'] for p in pages)):
        return None
    for p in pages:
        if (p['flags'] or p['labels'] or p['spend'] is not False or
                not 1<=p['words']<=60 or p['mergeCue']!='none'):
            return None
    # Hide the top HUD and chat/footer entirely, plus all letters found by
    # either pass. Avoid metadata by re-encoding from decoded pixels.
    frame[:256]=0
    frame[1040:]=0
    for x,y,w,h in regions:
        if not (0<=x<x+w<=720 and 0<=y<y+h<=1280):
            return None
        frame[max(0,y-14):y+h+14,max(0,x-18):x+w+18]=0
    if cv.countNonZero(cv.cvtColor(frame,cv.COLOR_BGR2GRAY))<180000:
        return None
    return cv.resize(frame,(216,384),interpolation=cv.INTER_AREA)


def preview(data):
    frame=screen.confirm_shape.decode(data)
    if frame is None:
        return None
    try:
        regions=[]
        pages=[screen.ocr(data,mode,regions=regions) for mode in (11,6)]
        small=masked(frame,pages,regions)
        if small is None:
            return None
        try:
            ok,b=cv.imencode('.png',small)
            return b if ok else None
        finally:
            small.fill(0)
    finally:
        frame.fill(0)


if __name__=='__main__':
    try:
        cv.setNumThreads(1)
        if len(sys.argv)!=1 or sys.stdout.isatty() or os.geteuid()==0:
            sys.exit(1)
        output=preview(sys.stdin.buffer.read(6*1024*1024+1))
        if output is None:
            sys.exit(1)
        try:
            sys.stdout.buffer.write(output)
            sys.stdout.buffer.flush()
        finally:
            output.fill(0)
    except Exception:
        sys.exit(1)
