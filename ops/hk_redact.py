"""Prepare a masked classifier input and an optional, separate private crop in memory."""
import os
import struct
from pathlib import Path
import sys

sys.path.insert(0,str(Path(__file__).resolve().parent))
import cv2 as cv
import entry_screen as screen


def masked(frame, pages, regions, *, report=None):
    # A single numeric category may be returned to the parent. Never send
    # details, bounding boxes, recognized words or pixels on rejection.
    def reject(code):
        if report is not None:
            report.append(code)
        return None
    if (frame.shape!=(1280,720,3) or len(pages)!=2 or not 1<=len(regions)<=120
            or len(regions)!=sum(p['words'] for p in pages)):
        return reject(20)
    for p in pages:
        if p['flags'] or p['labels']:
            return reject(21)
        if p['spend'] is not False:
            return reject(22)
        if not 1<=p['words']<=60:
            return reject(23)
        if p['mergeCue']!='none':
            return reject(24)
    # Hide the top HUD and chat/footer entirely, plus all letters found by
    # either pass. Avoid metadata by re-encoding from decoded pixels.
    frame[:256]=0
    frame[1040:]=0
    for x,y,w,h in regions:
        if not (0<=x<x+w<=720 and 0<=y<y+h<=1280):
            return reject(20)
        frame[max(0,y-14):y+h+14,max(0,x-18):x+w+18]=0
    if cv.countNonZero(cv.cvtColor(frame,cv.COLOR_BGR2GRAY))<180000:
        return reject(25)
    return cv.resize(frame,(216,384),interpolation=cv.INTER_AREA)


def panel_pixels(masked_frame):
    # This is the same already-scrubbed buffer used by masked(). Omit the
    # entire HUD/footer, plus a margin. No encoder metadata, never a file.
    if (masked_frame.shape!=(1280,720,3) or masked_frame.dtype.name!='uint8' or
            masked_frame[:256].any() or masked_frame[1040:].any()):
        raise ValueError()
    cropped=cv.resize(masked_frame[268:1028],(432,456),interpolation=cv.INTER_AREA)
    try:
        return cv.cvtColor(cropped,cv.COLOR_BGR2RGB)
    finally:
        cropped.fill(0)


def preview(data,*,panel=False,report=None):
    frame=screen.confirm_shape.decode(data)
    if frame is None:
        return None
    try:
        regions=[]
        pages=[screen.ocr(data,mode,regions=regions) for mode in (11,6)]
        small=masked(frame,pages,regions,report=report)
        if small is None:
            return None
        try:
            ok,b=cv.imencode('.png',small)
            if not ok:
                return None
            return (b,panel_pixels(frame)) if panel else b
        finally:
            small.fill(0)
    finally:
        frame.fill(0)


if __name__=='__main__':
    try:
        cv.setNumThreads(1)
        if sys.argv[1:] not in ([],['--panel']) or sys.stdout.isatty() or os.geteuid()==0:
            sys.exit(1)
        panel=len(sys.argv)==2
        report=[]
        output=preview(sys.stdin.buffer.read(6*1024*1024+1),panel=panel,report=report)
        if output is None:
            sys.exit(report[0] if report else 1)
        buffers=output if panel else (output,)
        try:
            if panel:
                sys.stdout.buffer.write(struct.pack('>I',buffers[0].nbytes))
            for part in buffers:
                sys.stdout.buffer.write(part)
            sys.stdout.buffer.flush()
        finally:
            for part in buffers:
                part.fill(0)
    except Exception:
        sys.exit(1)
