"""Match independent clear frames from an animated tutorial. No screen data on disk."""
import hashlib
import json
from pathlib import Path
import struct
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cv2 as cv
import numpy as np
import animated_merge as hand
from board_survey import require
from confirm_shape import decode
from tutorial_board import cells, compare, bubble_rect, bubble

N = 18


def signature(frame, point):
    # Small colour histogram and occupancy, no pixels or text. Used to check a
    # later frame, never used to reconstruct a tap location.
    x, y = point[:2]
    roi = frame[y-29:y+29, x-29:x+29]
    gray = cv.cvtColor(roi, cv.COLOR_BGR2GRAY)
    hsv = cv.cvtColor(roi, cv.COLOR_BGR2HSV)
    ink = (hsv[:,:,1] >= 85) & (hsv[:,:,2] >= 70)
    hist = np.bincount(hsv[:,:,0][ink]//15, minlength=12)
    return [int(gray.mean()), int(gray.std()), int(100*ink.mean()),
            *[int(round(100*v/gray.size)) for v in hist]]


def difference(frame, other, a, b):
    d = cv.absdiff(frame, other).max(axis=2)
    n = int((d>0).sum())
    noticeable = int((d>8).sum())
    strong = int((d>32).sum())
    d[a[1]-50:a[1]+125,a[0]-50:b[0]+125] = 0
    return [n, noticeable, strong, int((d>8).sum()), int((d>32).sum()), int(d.max())]


def hull(mask):
    x,y,w,h=cv.boundingRect(mask.astype(np.uint8))
    return [int(x),int(y),int(w),int(h),int(np.count_nonzero(mask))]


def zones(frames,grid,a,b,rect):
    # Identify, but do not ignore, animation outside the interacting objects.
    # Boundaries and counts only; no text, histograms, image data or hashes.
    low=frames[0].copy()
    high=low.copy()
    for f in frames[1:]:
        np.minimum(low,f,out=low)
        np.maximum(high,f,out=high)
    change=(high-low).max(axis=2)
    low.fill(0)
    high.fill(0)
    movement=(change>0).astype(np.uint8)
    groups=cv.dilate(movement,np.ones((13,13),np.uint8))
    _,labels,stats,_=cv.connectedComponentsWithStats(groups)
    totals=np.bincount(labels[movement==1],minlength=len(stats))
    parts=[]
    for label in sorted(range(1,len(totals)),key=lambda k:-totals[k])[:8]:
        x,y,w,h,_=stats[label]
        xx,yy=slice(x,x+w),slice(y,y+h)
        original=(labels[yy,xx]==label) & (change[yy,xx]>0)
        dx,dy,dw,dh,area=hull(original)
        parts.append([int(x+dx),int(y+dy),dw,dh,area,int(change[yy,xx][original].max())])
    left,top,pitch=grid[:3]
    x,y,w,h=rect
    bottom=round(top+.6*pitch)
    right=round(left+.7*pitch)
    contents=(change>0).astype(np.uint8)
    checks=[contents[:top], contents[top:bottom,left:right],
        contents[a[1]-50:a[1]+125,a[0]-50:b[0]+125],contents[y:y+h,x:x+w],
        contents[bottom:,:x],contents[y+h:]]
    return {'samples':len(frames),'parts':parts,'regions':[int(r.sum()) for r in checks],
            'bounds':[hull(change>th) for th in (0,2,8,20,32)]}


def clear_match(frames, video, hashes, inspect=hand.inspect):
    raw = inspect(frames,video)
    out = {'stage':raw['stage']}
    if 'motion' in raw:
        out['motion'] = raw['motion']
    if raw['stage'] not in ('tracked','animation','motion','video','decoder'):
        return out
    slots = raw['steady']
    grid, pair = raw['grid'], raw['pair']
    left,right = tuple(pair[:2]),tuple(pair[2:])
    ref = cells(grid,frames[0])
    a,b = ref[left][:2],ref[right][:2]
    out.update(grid=grid, pair=pair, clear=len(slots), identical=raw['identical'],
               drift=max(raw['drift']), rect=bubble_rect(frames[-1]))
    if not slots:
        return out
    out['score'] = [compare(frames[i],a,b) for i in slots]
    # Avoid a quadratic scan of full-frame buffers. If no exact pair
    # exists compare only consecutive clear observations for diagnostics.
    adjacent = list(zip(slots,slots[1:]))
    out['near'] = [0]*6 if raw['identical']>=2 else min(
        difference(frames[i],frames[j],a,b) for i,j in adjacent)
    sharp = [frames[k] for k,(s,e,t) in zip(slots,out['score']) if s>=95 and e<=9 and t<=9]
    if len(sharp)>=2:
        out['zones']=zones(sharp,grid,a,b,out['rect'])
    if raw['stage']!='tracked':
        return out
    # Encoding must be identical as well as the pixels. Keep both indices in
    # process only. A single picture or an interpolated video frame never counts.
    matches = [(i,j) for i in slots for j in slots if i<j and hashes[i]==hashes[j]]
    if not matches:
        out['stage']='encoding'
        return out
    i,j = max(matches,key=lambda p:p[1])
    frame=frames[j]
    out['stage']='conflict'
    if (not hand.equivalent(grid,hand.geometry(frame)) or
            not np.array_equal(frames[i],frame) or
            not hand.tutorial(bubble(frame,out['rect']))):
        return out
    unique=hand.locate([frame],grid)
    if len(unique)!=1 or unique[0][0]!=left or unique[0][1]!=right:
        return out
    # Every pointer stroke must cross between the centres of the same two
    # cells and complete the same direction. Ignore drops and one-off motion.
    track=raw['motion']
    if (track['direction'] not in (-1,1) or track['clear']<5 or track['outside']>45 or
            len(track['votes'])<2 or any(v[0]!=track['direction'] or
            abs(min(v[2:])-a[0])>18 or abs(max(v[2:])-b[0])>18 for v in track['votes'])):
        return out
    if max(difference(frame,f,a,b)[4] for f in frames)>120:
        out['stage']='outside'
        return out
    if track['direction']<0:
        a,b=b,a
    out.update(stage='ready', indices=[i,j], box=[*a,*b], profiles=[signature(frame,a),signature(frame,b)])
    return out


def packet(stream):
    length, = struct.unpack('>I',stream.read(4))
    require(0<length<=6*1024**2)
    data = stream.read(length)
    require(len(data)==length)
    frame = decode(data)
    require(frame is not None)
    return data,frame


def analyze(stream):
    frames, hashes = [], []
    try:
        for i in range(N):
            data,frame = packet(stream)
            frames.append(frame)
            hashes.append(hashlib.sha256(data).digest())
            if i in (0,N-1) and not hand.unguarded(data):
                return {'stage':'guard'}
        video = stream.read(4*1024**2+1)
        require(len(video)<=4*1024**2)
        result=clear_match(frames,video,hashes)
        if result['stage']=='ready':
            # OCR the exact selected frame, independently of the endpoints.
            data = cv.imencode('.png',frames[result['indices'][1]])[1].tobytes()
            if not hand.unguarded(data):
                return {'stage':'guard'}
        return result
    finally:
        for frame in frames:
            frame.fill(0)


def post_view(prior, frames):
    # The new scene may have moved on. Never interpret a disappearing or
    # covered board as a consumed source. This is a visual effect, not proof of
    # the level or currency cost of the resulting item.
    grid,pair,profiles = prior['grid'],prior['pair'],prior['profiles']
    positions = [tuple(pair[:2]),tuple(pair[2:])]
    if prior['direction']==-1:
        positions.reverse()
    points = [[round(grid[0]+(col-.5)*grid[2]/10), round(grid[1]+(row-.5)*grid[2]/10)]
              for row,col in positions]
    samples=[]
    for f in frames:
        if not hand.equivalent(grid,hand.geometry(f)):
            continue
        x,y = points[0]
        u,v = points[1]
        if hand.pointer(f,[min(x,u),y],[max(x,u),v]) is not None:
            continue
        source,target = [signature(f,p) for p in points]
        dist = sum(abs(a-b) for a,b in zip(profiles[1][3:],target[3:]))
        similar = compare(f,points[0],points[1])[0]
        # Recognize only an empty, nearly flat source and a new coloured item.
        vacant=source[1]<=12 and source[2]<=4 and source[0]>=45
        fresh=(target[1]>=20 and target[2]>=9 and dist>=14 and similar<65)
        samples.append([int(vacant),int(fresh),source[1],source[2],target[1],target[2],dist,similar])
    if len(samples)<2:
        return {'stage':'obscured','samples':samples}
    stable=max(s[5] for s in samples)-min(s[5] for s in samples)<=6
    if stable and all(s[0] and s[1] for s in samples):
        stage='source-clear-target-changed'
    elif all(s[-1]>=90 for s in samples):
        stage='same-pair'
    else:
        stage='uncertain'
    return {'stage':stage,'samples':samples}


def post(stream):
    frames=[]
    try:
        length, = struct.unpack('>I',stream.read(4))
        require(0<length<=640)
        prior=json.loads(stream.read(length))
        for i in range(6):
            data,frame=packet(stream)
            frames.append(frame)
            if i in (0,5):
                for mode in (11,6):
                    p=hand.ocr(data,mode)
                    if p['spend'] or set(p['flags'])-{'play','button'}:
                        return {'stage':'guard','samples':[]}
        require(not stream.read(1))
        return post_view(prior,frames)
    finally:
        for f in frames:
            f.fill(0)


if __name__=='__main__':
    try:
        cv.setNumThreads(1)
        require(not sys.stdin.isatty() and not sys.stdout.isatty() and sys.argv[1:] in ([],['post']))
        result=post(sys.stdin.buffer) if len(sys.argv)>1 else analyze(sys.stdin.buffer)
        print(json.dumps(result,separators=(',',':')))
    except Exception:
        print('{"stage":"unavailable"}')
