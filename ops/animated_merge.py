"""Measure the path of a moving tutorial hand on a brightly highlighted pair.
Only local memory, fixed vocabulary, geometry and frame indices. Never issue inputs.
"""
import hashlib
import json
import os
from pathlib import Path
import struct
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cv2 as cv
import numpy as np
from board_survey import COUNT, require, seams
from confirm_shape import decode
from entry_screen import ocr
from tutorial_board import fit_grid, bubble_rect, bubble, cells, compare


def tutorial(readings):
    if len(readings) != 3:
        return False
    tags = set(readings[0]['tags'])
    if 'merge' not in tags or not tags <= {'merge','move','pair','make','item'}:
        return False
    if not ('pair' in tags or {'item','make'} <= tags):
        return False
    return (all(set(p['tags']) == tags and 3 <= p['words'] <= 16 and p['good'] >= p['words']-1
                and p['words'] == readings[0]['words'] for p in readings)
            and max(p['conf'] for p in readings) >= 65)


def unguarded(data):
    for mode in (11, 6):
        p = ocr(data, mode)
        if p['flags'] or p['labels'] or p['spend'] is not False or not 1 <= p['words'] <= 60 or p['mergeCue'] != 'none':
            return False
    return True


def geometry(frame):
    roi=frame[256:1040]
    return fit_grid(seams(roi,True),seams(roi,False),reject_conflict=True)


def equivalent(one,two):
    return bool(one and two and all(abs(a-b) <= c for a,b,c in zip(one,two,(2,2,4))))


def locate(frames, grid):
    # Find a single distinctive adjacent pair in the highlighted cells.
    observations=[cells(grid,f) for f in frames]
    stable = {}
    for pos in sorted(set.intersection(*(set(d) for d in observations))):
        series = [m[pos] for m in observations]
        if min(s[2] for s in series) >= 135 and min(s[4] for s in series) >= 60:
            stable[pos] = series[0]
    candidates = []
    for a, one in stable.items():
        for b, two in stable.items():
            if a >= b or abs(b[1]-a[1])+abs(b[0]-a[0]) != 1:
                continue
            similarity = []
            for f, reading in zip(frames, observations):
                if any(reading[k][3]<20 or reading[k][5]<8 for k in (a,b)):
                    continue
                similarity.append(compare(f,one,two))
            if any(r[0]>=84 and r[1]<=16 for r in similarity):
                candidates.append((a,b,one[:2],two[:2],similarity))
    return candidates


def path_summary(xs,pitch,centres=None):
    # Reject reversals and random flutter. A reset starts a new stroke.
    groups=[]
    for index,x in enumerate(xs):
        if x is None:
            continue
        if not groups or index-groups[-1][-1][0]>3 or abs(x-groups[-1][-1][1])>pitch*.38:
            groups.append([])
        groups[-1].append((index,x))
    votes=[]
    boundaries=[]
    for group in groups:
        if len(group)<5:
            continue
        positions=[x for _,x in group]
        dist=positions[-1]-positions[0]
        travel=sum(abs(x-y) for x,y in zip(positions,positions[1:]))
        if pitch*.57<=abs(dist)<=pitch*1.28 and travel <= abs(dist)*1.18+4:
            votes.append([1 if dist>0 else -1, len(group), positions[0], positions[-1]])
            boundaries.append((group[0][0]==0,group[-1][0]==len(xs)-1))
    signs=set(v[0] for v in votes)
    # A capture can start or finish half way through the gesture. Keep
    # conflicting strokes; only discard an in-bounds recording fragment
    # if two complete and independently centred strokes still agree.
    if centres and len(signs)==1 and len(votes)>=3:
        left,right=centres
        source,target=(left,right) if votes[0][0]==1 else (right,left)
        def partial(v,edges):
            start,end=edges
            _,_,x,y=v
            return ((start and left<=x<=right and abs(x-source)>18 and abs(y-target)<=18) or
                    (end and left<=y<=right and abs(y-target)>18 and abs(x-source)<=18))
        kept=[v for v,b in zip(votes,boundaries) if not partial(v,b)]
        if sum(abs(v[2]-source)<=18 and abs(v[3]-target)<=18 for v in kept)>=2:
            votes=kept
    return (votes[0][0] if len(votes)>=2 and len(signs)==1 else 0),votes[:5]


def pointer(frame, start, end):
    x,y=start
    u,v=end
    area=frame[y-30:y+125,x-22:u+130]
    mask=cv.inRange(area,(195,195,195),(255,255,255))
    mask=cv.morphologyEx(mask,cv.MORPH_CLOSE,np.ones((3,3),np.uint8))
    _,_,stats,_=cv.connectedComponentsWithStats(mask)
    matches=[]
    for l,t,w,h,n in stats[1:]:
        if (58<=w<=108 and 58<=h<=108 and 2350<=n<=6400 and .78<=w/h<=1.28
                and 17<=t<=61 and 8<=l<=u-x+46 and l+w<area.shape[1] and t+h<area.shape[0]):
            matches.append(int(l+x-22))
    return matches[0] if len(matches)==1 else None


def read_movie(video):
    # Linux memfd prevents filenames, original frames and MP4 residue on disk.
    require(video[:4]==b'\0\0\0\1' or video[:3]==b'\0\0\1')
    fd=os.memfd_create('hand',os.MFD_CLOEXEC)
    cap=None
    try:
        require(os.write(fd,video)==len(video))
        os.lseek(fd,0,os.SEEK_SET)
        cap=cv.VideoCapture('/proc/self/fd/'+str(fd),cv.CAP_FFMPEG)
        require(cap.isOpened())
        for _ in range(360):
            ok,frame=cap.read()
            if not ok:
                break
            try:
                require(frame.shape==(1280,720,3))
                yield frame
            finally:
                frame.fill(0)
    finally:
        if cap is not None:
            cap.release()
        os.close(fd)


def motion(movie, first, a, b):
    positions=[]
    clear=0
    worst=0
    # Only the active cells and the cursor tail may be animated. Compression
    # is tolerated for motion analysis, never used for the final identity lock.
    def compact(frame):
        return cv.resize(frame,(180,320),interpolation=cv.INTER_AREA)
    base=compact(first)
    for frame in movie:
        hand=pointer(frame,a,b)
        positions.append(hand)
        if hand is None:
            corr,mae,bad=compare(frame,a,b)
            if corr>=90 and mae<=14 and bad<=16:
                clear+=1
        diff=cv.absdiff(base,compact(frame)).max(axis=2)
        diff[(a[1]-52)//4:(a[1]+137)//4,(a[0]-55)//4:(b[0]+132)//4]=0
        worst=max(worst,int((diff>38).sum()))
    direction,votes=path_summary(positions,b[0]-a[0],(a[0],b[0]))
    points=[x for x in positions if x is not None]
    return {'frames':len(positions),'tracked':len(points),'clear':clear,'outside':worst,
            'span':[min(points),max(points)] if points else [],'votes':votes,'direction':direction}


def inspect(frames,video,read=bubble,decode_video=read_movie):
    out={'stage':'grid'}
    grid=geometry(frames[0])
    end=geometry(frames[-1])
    if not equivalent(grid,end):
        if grid and end:
            out['lattice']=[1,1,1]
            return out
        if len(frames)<6:
            return out
        # A pointer can obscure one edge. Inspect three distinct samples
        # from each end, never substitute an earlier batch or fill pixels.
        start_fits=[g for g in [grid,geometry(frames[1]),geometry(frames[2])] if g]
        end_fits=[g for g in [end,geometry(frames[-2]),geometry(frames[-3])] if g]
        fits=start_fits+end_fits
        conflict=any(not equivalent(g,h) for g in fits for h in fits)
        out['lattice']=[len(start_fits),len(end_fits),int(conflict)]
        if not start_fits or not end_fits or len(fits)<3 or conflict:
            return out
        grid=start_fits[0]
    out['grid']=grid
    out['stage']='prompt'
    rect=bubble_rect(frames[0])
    if not rect or rect!=bubble_rect(frames[-1]) or rect[1]<grid[1]+.55*grid[2]:
        return out
    x,y,w,h=rect
    if any(not np.array_equal(frames[0][y:y+h,x:x+w],f[y:y+h,x:x+w]) for f in frames[1:]):
        out['stage']='prompt-changed'
        return out
    if not tutorial(read(frames[-1],rect)):
        return out
    out['stage']='pair'
    found=locate(frames,grid)
    out['candidates']=len(found)
    if len(found)!=1:
        return out
    left,right,a,b,similarity=found[0]
    out.update(pair=[*left,*right],quality=similarity)
    if left[0]!=right[0] or abs(b[1]-a[1])>2 or b[0]+130>=720 or a[1]+125>=y:
        return out
    clear=[]
    digests=[]
    drift=[]
    for i,frame in enumerate(frames):
        mask=cv.absdiff(frame,frames[0])
        mask[a[1]-50:a[1]+125,a[0]-50:b[0]+125]=0
        drift.append(int(np.count_nonzero(mask.max(axis=2)>8)))
        score,delta,bad=compare(frame,a,b)
        if pointer(frame,a,b) is None and score>=92 and delta<=12 and bad<=13:
            clear.append(i)
            digests.append(hashlib.sha256(frame.tobytes()).digest())
    out.update(stage='video',steady=clear,identical=max((digests.count(d) for d in digests),default=0),drift=drift)
    if not video:
        return out
    try:
        track=motion(decode_video(video),frames[0],a,b)
    except Exception:
        out['stage']='decoder'
        return out
    out['motion']=track
    if (track['frames']>=40 and track['clear']>=4 and track['outside']<=120 and
            track['direction'] and track['span'][0] >= a[0]-15 and track['span'][0] <= a[0]+28 and
            b[0]-18 <= track['span'][1] <= b[0]+30):
        out['stage']='tracked' if out['identical']>=2 else 'animation'
    else:
        out['stage']='motion'
    return out


def analyze(stream):
    frames=[]
    try:
        for i in range(COUNT):
            length, = struct.unpack('>I',stream.read(4))
            require(0<length<=6*1024**2)
            data=stream.read(length)
            frame=decode(data)
            require(frame is not None)
            frames.append(frame)
            if i in (0,COUNT-1) and not unguarded(data):
                return {'stage':'guard'}
        video=stream.read(4*1024*1024+1)
        require(len(video)<=4*1024*1024)
        return inspect(frames,video)
    finally:
        for frame in frames:
            frame.fill(0)


if __name__=='__main__':
    try:
        cv.setNumThreads(1)
        require(not sys.stdin.isatty() and not sys.stdout.isatty() and len(sys.argv)==1)
        print(json.dumps(analyze(sys.stdin.buffer),separators=(',',':')))
    except Exception:
        print('{"stage":"unavailable"}')
