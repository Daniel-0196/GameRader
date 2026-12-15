"""Match independent clear frames from an animated tutorial. No screen data on disk."""
import hashlib
import json
import re
import subprocess
from pathlib import Path
import struct
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cv2 as cv
import numpy as np
import animated_merge as hand
from board_survey import require
from confirm_shape import decode, candidates as buttons
from tutorial_board import cells, compare, bubble_rect, bubble

N = 18
MAX_BATCH = 30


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


def readings(frame, extra=False, include_word=False, *, margin=24, scale=3):
    # Crop only the narrowly measured dim area. A decoded word is transient.
    # Include real surrounding pixels on all sides: cutting a glyph at the
    # measurement boundary can turn it into a false currency indicator.
    crop = frame[90-margin:240+margin,88-margin:208+margin]
    gray = cv.cvtColor(crop, cv.COLOR_BGR2GRAY)
    sample = cv.normalize(gray,None,0,255,cv.NORM_MINMAX)
    sample = cv.resize(sample,None,fx=scale,fy=scale,interpolation=cv.INTER_CUBIC)
    if extra:
        sample = cv.threshold(sample,0,255,cv.THRESH_BINARY|cv.THRESH_OTSU)[1]
        sample = cv.copyMakeBorder(sample,24,24,24,24,cv.BORDER_CONSTANT,value=255)
    for mode in (11,6):
        raw = subprocess.run(['/usr/bin/tesseract','stdin','stdout','-l','eng','--psm',str(mode),'tsv'],
            input=cv.imencode('.png',sample)[1].tobytes(),stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,timeout=3,check=True,
            env={'LANG':'C.UTF-8','PATH':'/usr/bin:/bin','OMP_THREAD_LIMIT':'1'})
        for line in raw.stdout.decode('utf8').splitlines()[1:]:
            fields=line.split('\t',11)
            if len(fields)!=12 or fields[0]!='5':
                continue
            text=fields[11].strip().lower()
            conf=float(fields[10])
            kind=1 if re.search(r'[$€£¥]|buy|coin|gem|collect|offer|sale|order|pay|cost|tap|send|agree',text) else (
                2 if re.search(r'[0-9]{2,}',text) else
                3 if conf>=40 and re.search(r'[0-9]',text) else
                4 if conf>=40 and re.search(r'[a-z]{2,}',text) else 0)
            if kind:
                x,y,w,h=map(int,fields[6:10])
                pad=margin*scale+(24 if extra else 0)
                x,y=x-pad,y-pad
                l,t=max(0,x//scale),max(0,y//scale)
                r,b=min(120,(x+w+scale-1)//scale),min(150,(y+h+scale-1)//scale)
                if l<r and t<b:
                    row=[mode+20*int(extra),kind,max(0,int(conf)),l,t,r-l,b-t]
                    if include_word:
                        row.append(text)
                    yield row


def text_risk(frame):
    return any(readings(frame))


def decoration_survey(frames,read=readings):
    # A local-only experiment. No output here authorizes an action.
    stack=np.stack([f[90:240,88:208] for f in frames])
    movable=np.any(stack.max(axis=0)!=stack.min(axis=0),axis=2)
    hits=[]
    for i in (0,len(frames)//2,len(frames)-1):
        for extra in (False,True):
            for mode,kind,conf,x,y,w,h in read(frames[i],extra):
                count=int(movable[y:y+h,x:x+w].sum())
                hits.append([i,mode,kind,conf,x,y,w,h,count])
    # Withhold each sample and test the colour limits against the remaining
    # observations. Do not export any limits or pixels.
    withheld=[]
    for i in range(len(stack)):
        rest=np.delete(stack,i,axis=0)
        lo,hi=rest.min(axis=0).astype(np.int16),rest.max(axis=0).astype(np.int16)
        d=np.maximum(lo-stack[i],stack[i]-hi)
        withheld.append([int((d>0).sum()),max(int(d.max()),0)])
        rest.fill(0)
    stack.fill(0)
    return {'total':min(len(hits),999),'hits':hits[:12],'withheld':withheld}


def stable_text(frames,indices,movable,read=readings,reasons=None,anchors=None):
    # Borders of a dark illustration can form spurious tokens in block mode.
    # Protect all purchase/choice strings and multi-digit readings, a confident
    # digit, repeated overlapping digits, and stable text. Never output words.
    seen=[]
    # OCR on the padded crop can split a single counter or attach a glyph
    # from the surrounding art. Group exact, entirely stationary boxes, not
    # similar strings, and never let a price or timer participate.
    stationary={}
    def explain(reason,hit):
        if reasons is not None:
            reasons.append([reason,*hit])
    for k in indices:
        for extra in (False,True):
            for mode,kind,conf,x,y,w,h,word in read(frames[k],extra,True):
                overlap=int(movable[y:y+h,x:x+w].sum())
                hit=[mode,kind,conf,x,y,w,h,overlap]
                # Enlarging the crop can include a static counter outside
                # the animation. Only an isolated one- or two-digit read at
                # this edge can be protected, and only if its entire overlap
                # is unchanged in all frames. Price marks are always kind 1.
                if (anchors is not None and kind in (2,3) and not overlap and
                        x>=80 and x+w==120 and y>=105 and h<=35):
                    plain=bool(re.fullmatch(r'[0-9]{1,2}',word))
                    # Do not normalize signs, units, times, or amounts into
                    # ordinary digits. A clipped fragment alone is never enough.
                    fragment=bool(kind==3 and len(word)<=4 and re.search('[0-9]',word) and
                                  not re.search(r'[:@+$€£¥/%.#,=\-]|[a-z]{2,}|[0-9][smhdx]|[x][0-9]',word))
                    if plain or fragment:
                        stationary.setdefault((x,y,w,h),[]).append((k,plain,hit))
                        continue
                    if kind==3:
                        explain(3,hit)
                        if reasons is None:
                            return True
                        continue
                if kind in (1,2) or (kind==3 and conf>=65):
                    explain(kind,hit)
                    if reasons is None:
                        return True
                    continue
                word=re.sub(r'[^a-z0-9]','',word)
                if re.search(r'(ad[s]?|claim|ok|shop|pay|sell|agree|yes|sale|spend|bonus|energy|accept|log[in]*|save|gift|reward|free|watch|sign|send|confirm|price|data|login|trial|diamond|upgrade|buy)',word) and len(word)>=3:
                    explain(4,hit)
                    if reasons is None:
                        return True
                    continue
                # A stationary, non-interactive word is still locked pixel
                # for pixel. Never ignore a confidence-bearing numeric label.
                if kind==4 and not overlap:
                    continue
                if conf>=78:
                    explain(5,hit)
                    if reasons is None:
                        return True
                for j,old,old_kind,ox,oy,ow,oh in seen:
                    dx=max(0,min(x+w,ox+ow)-max(x,ox))
                    dy=max(0,min(y+h,oy+oh)-max(y,oy))
                    if dx*dy < .4*min(w*h,ow*oh):
                        continue
                    if (kind==3 and old_kind==3) or (word==old and k!=j and len(word)>=2):
                        explain(6 if kind==3 else 7,hit)
                        if reasons is None:
                            return True
                        break
                seen.append((k,word,kind,x,y,w,h))
    for rect,group in stationary.items():
        # All bytes in this rectangle are re-checked by a second decoder
        # before a lock may be issued, and on every fresh phone readback.
        if all(p for _,p,_ in group) or (any(p for _,p,_ in group) and len({i for i,_,_ in group})>=2):
            anchors.append(list(rect))
        else:
            for _,_,hit in group:
                explain(3,hit)
                if reasons is None:
                    return True
    return bool(reasons)


def numeric_form(word):
    # Never reinterpret a currency, price, quantity, timer or label as a
    # decorative mark. Only digits and neutral OCR brackets are admitted.
    if re.fullmatch('[0-9]{1,2}',word):
        return 1
    if re.fullmatch(r'[\(\[\{]?[0-9]{1,2}[\)\]\}]?',word):
        return 2
    return 0


def contextual_counter(frames,indices,moving,signals,original,anchors,read=readings):
    """Resolve a clipped reading only by independent, wider context.

    The full-frame guards, repeated trajectory, geometry and actual PNG
    readback remain mandatory. Return a diagnostic category, never a target.
    """
    if not signals or len(signals)>8 or len(set(indices))<3 or not N<=len(frames)<=MAX_BATCH:
        return 1
    # Active controls, text, uncertain pairs and any price are always final.
    if not original:
        return 1
    if any(reason not in (2,3,6) or kind not in (2,3) for reason,_,kind,*_ in signals):
        return 2
    if any(kind==1 or (kind in (2,3) and not numeric_form(word))
            for _,(_,kind,_,x,y,w,h,word) in original):
        return 3
    edge=[]
    interior=[]
    for reason,mode,kind,conf,x,y,w,h,changed in signals:
        if x+w==120 and y>=105 and x>=80 and 0<h<=35 and not changed:
            edge.append((x,y,w,h))
        elif (reason==2 and kind==2 and mode in (6,26) and conf<45 and
              w>=2*h and h>=28 and changed*5>=4*w*h and x>1 and x+w<119 and y>1 and y+h<149):
            # A single, poorly segmented block cannot be classified as an
            # illustration if any other representation also finds digits.
            interior.append((x,y,w,h))
        else:
            return 4
    if len(interior)>1:
        return 4
    if interior:
        # Only a dim, recurring pose with a phase measured to within five
        # colour levels is eligible for a second interpretation of weak text.
        best=False
        for a in range(len(indices)):
            first=frames[indices[a]][90:240,88:208]
            for i in indices[a+1:]:
                last=frames[i][90:240,88:208]
                delta=cv.absdiff(first,last).max(axis=2)
                if int(delta.max())<=5 and int((delta>0).sum())<=1250:
                    best=True
        if not best:
            return 4
        x,y,w,h=interior[0]
        overlaps=[r for _,r in original if r[1] in (2,3) and
                  x<r[3]+r[5] and r[3]<x+w and y<r[4]+r[6] and r[4]<y+h]
        if len(overlaps)!=1:
            return 4
    # A broader, independently scaled region includes the full right end of
    # the counter. Demand clean sparse AND block readings on all three images.
    broad=[]
    protected=[]
    def wider(f,extra,raw):
        k=next(i for i in indices if frames[i] is f)
        for hit in read(f,extra,raw,margin=60,scale=2):
            broad.append((k,hit))
            yield hit
    if stable_text(frames,indices,moving,read=wider,anchors=protected):
        return 5
    if any(kind==1 or (kind in (2,3) and (not numeric_form(token) or
           [x,y,w,h] not in protected))
           for _,(_,kind,_,x,y,w,h,token) in broad):
        return 6
    # Clipped glyphs must be covered by independently corroborated, byte
    # invariant counters. A moving digit, unit, sign or suffix is not eligible.
    witnesses={}
    for index,(_,kind,confidence,x,y,w,h,token) in [*original,*broad]:
        key=(x,y,w,h)
        if kind not in (2,3) or numeric_form(token)!=1 or confidence<60:
            continue
        if list(key) not in anchors+protected:
            continue
        witnesses.setdefault((key,token),set()).add(index)
    extra=[]
    for x,y,w,h in edge:
        def supports(rect):
            u,v,a,b=rect
            return u<=x and u+a>=x+w and v<=y and v+b>=y+h
        readings_here={t.strip('()[]{}') for _,(_,k,_,l,u,a,b,t) in original
                       if k in (2,3) and (x,y,w,h)==(l,u,a,b)}
        if not readings_here or not any(supports(box) and len(phases)>=2 and
                all(token.endswith(t) for t in readings_here) for (box,token),phases in witnesses.items()):
            return 7
        if moving[y:y+h,x:x+w].any():
            return 7
    if interior and not any(len(ids)>=2 for ids in witnesses.values()):
        return 7
    for box in protected:
        if box not in anchors and box not in extra:
            extra.append(box)
    if len(anchors)+len(extra)>12:
        return 7
    anchors.extend(extra)
    return 0


def risk_type(word):
    # Fixed categories, not content. Explicit units and currency outrank
    # ambiguous separators in a clipped ratio or timer.
    for n,pattern in enumerate((
            r'[$€£¥₹₩]|\b(?:usd|hkd|cny|eur|gbp)\b|元',
            r'[0-9][.,][0-9]{2}',r'[0-9][.,][0-9]',r'[0-9]:[0-9]',
            r'[+-][0-9]',r'%',r'@|\bid\b|account|login|privacy|consent|data|tracking',
            r'coin|gem|energy|stamina|refill|diamond|ticket',
            r'purchase|shop|checkout|pay|buy|price|billing|trial|spend|cost',
            r'collect|claim|reward|offer|watch|\bads?\b',r'accept|confirm|agree|tap|send|order|choose',
            r'id\b'),1):
        if re.search(pattern,word,re.IGNORECASE):
            return n
    return 13


def warning_summary(hits,moving):
    grouped={}
    for k,(mode,kind,conf,x,y,w,h,word) in hits:
        if kind!=1 and not CONTROL.search(word):
            continue
        key=(risk_type(word),int(x+w==120),int(moving[y:y+h,x:x+w].any()))
        seen=grouped.setdefault(key,[set(),0])
        seen[0].add(k)
        seen[1]=max(seen[1],conf)
    return [[*key,len(seen),conf] for key,(seen,conf) in sorted(grouped.items())[:12]]


def diagnose(stream):
    frames=[]
    try:
        for i in range(6):
            data,f=packet(stream)
            frames.append(f)
            if i in (0,5) and not hand.unguarded(data):
                return {'stage':'guard','signals':[]}
        require(not stream.read(1))
        crops=np.stack([f[90:240,88:208] for f in frames])
        moving=np.any(crops.min(axis=0)!=crops.max(axis=0),axis=2)
        crops.fill(0)
        signals=[]
        original=[]
        wide=[]
        indices=(0,2,5)
        def gather(f,extra,raw):
            k=next(i for i in indices if frames[i] is f)
            for h in readings(f,extra,raw):
                original.append((k,h))
                yield h
        stable_text(frames,indices,moving,read=gather,reasons=signals)
        for k in indices:
            wide.extend((k,h) for h in readings(frames[k],False,True,margin=60,scale=2))
        return {'stage':'measured','signals':signals[:12],
                'small':warning_summary(original,moving),'wide':warning_summary(wide,moving)}
    finally:
        for f in frames:
            f.fill(0)


def narrator_tip(frame, edge, pitch, excess):
    """Recognize the top of a story portrait intruding onto the board rim.

    Find the silhouette independently below the board. Its bright component
    must continue into the dialogue region beside the verified speech bubble.
    Never cut off a row or ignore the rest of the board. The full tip also
    remains inside the digest, exactly like the rest of the tutorial layer.
    """
    bubble=bubble_rect(frame)
    if not bubble:
        return
    bx,by,bw,bh=bubble
    if not (1.8*pitch<bx<2.85*pitch and 0<by-edge<.4*pitch and bw>4*pitch and bh>pitch):
        return
    yy,xx=np.where(excess)
    if (not len(xx) or len(xx)>int(pitch*10) or yy.min()<edge-.14*pitch or
            xx.max()>=bx or xx.min()<.4*pitch):
        return
    # The adjacent portrait must extend at least a full pitch below the
    # rim. The tip alone, arbitrary bright fragments, and buttons over it
    # are insufficient, even when a speech bubble is present.
    top=edge-round(.32*pitch)
    cut=frame[top:by+bh,:bx]
    lights=np.uint8(cv.cvtColor(cut,cv.COLOR_BGR2GRAY)>168)
    kernel=cv.getStructuringElement(cv.MORPH_ELLIPSE,(9,9))
    mask=cv.morphologyEx(lights,cv.MORPH_CLOSE,kernel)
    _,labels,stats,_=cv.connectedComponentsWithStats(mask)
    shapes=[]
    for i,(l,t,w,h,area) in enumerate(stats[1:],1):
        if (.8*pitch<=w<=1.9*pitch and pitch<=h<=2.5*pitch and area>=.32*pitch*pitch and
                edge-.12*pitch<=t+top<=edge+.06*pitch and 0<bx-l-w<.6*pitch and
                t+top+h>edge+pitch and .18*w*h<area<.83*w*h):
            shapes.append(i)
    if len(shapes)!=1:
        return
    rim=cv.dilate(np.uint8(labels==shapes[0]),cv.getStructuringElement(cv.MORPH_ELLIPSE,(17,17)))
    if not rim[yy-top,xx].all():
        return
    return True


def spotlight(frames, sharp, grid, a, b, report=None):
    """Verify a single tutorial aperture independently of text or hand position.

    Measure rings around the actual two detected cell centres. A bright panel,
    a second bright control, or a shifted highlight fails. No absolute target
    location is accepted from configuration or from a model.
    """
    pitch=grid[2]/10
    if not (N<=len(frames)<=MAX_BATCH and len(set(sharp))>=4 and 80<=pitch<=99 and
            abs(a[1]-b[1])<=2 and abs(b[0]-a[0]-pitch)<3 and min(a[1],b[1])>450):
        return
    x,y=(a[0]+b[0])/2,(a[1]+b[1])/2
    if not (x>1.6*pitch and x+1.6*pitch<720 and y-1.6*pitch>300 and y+1.6*pitch<1040):
        return
    angle=np.arange(96)*np.pi/48
    def ring(r):
        return np.rint(y+pitch*r*np.sin(angle)).astype(int),np.rint(x+pitch*r*np.cos(angle)).astype(int)
    inner,outer=ring(1.18),ring(1.43)
    rows,cols=np.ogrid[0:1280,0:720]
    edge=round(y+1.5*pitch)
    arena=(rows>=grid[1]) & (rows<edge) & ((rows-y)**2+(cols-x)**2>(1.54*pitch)**2)
    good,weakest,peak,tip=96,24,0,False
    for k in sharp:
        f=frames[k]
        light=f[inner].max(axis=1)
        dark=f[outer].max(axis=1)
        contrast=(light>=135) & (dark<=72)
        weakest=min(weakest,min(int(section.sum()) for section in np.split(contrast,4)))
        good=min(good,int(contrast.sum()))
        # clear_samples has already proved that the entire board surrounding
        # the two cells is immutable. Verify this again for the portrait rim.
        if tip:
            if not np.array_equal(f[edge-16:edge],frames[sharp[0]][edge-16:edge]):
                return
        lightness=f.max(axis=2)
        outside=int(lightness[arena].max())
        if tip:
            outside=int(lightness[arena & ~excess].max())
            if outside>68:
                return
        if outside>68:
            excess=arena & (lightness>68)
            if k==sharp[0] and narrator_tip(f,edge,pitch,excess):
                tip=True
                outside=int(lightness[arena & ~excess].max())
            elif report is not None:
                yy,xx=np.where(excess)
                report['rim']=[int(edge-yy.min()),int(xx.max()-xx.min()+1),len(xx),outside]
        peak=max(peak,outside)
    if report is not None:
        report['rings']=[good,weakest,peak,int(tip)]
    if good>=76 and weakest>=15 and peak<=72:
        return [good,peak]


def animated_speck(hit, moving):
    """An isolated zero-confidence mark entirely inside moving artwork.

    This is only a candidate for a second reading. A word, an amount, a
    repeated mark or any supported result in the wider crop is still final.
    """
    mode,kind,confidence,x,y,w,h,word=hit
    return (kind==1 and confidence==0 and mode in (6,11) and 0<w<=13 and 0<h<=13
            and 0<x<x+w<120 and 0<y<y+h<150 and moving[y:y+h,x:x+w].all()
            and len(word)==1 and word in '$€£¥')


def protected_background(frames,sharp,moving,reasons,original,anchors,read=readings,report=None):
    """Treat clipped, stationary background glyphs as immutable pixels.

    This applies only to an unambiguous, isolated tutorial spotlight. It cannot
    overrule a payment, account, energy, moving numeral, action or text flag.
    A cropped OCR result is not used to infer a count or calculate a cost.
    """
    if (not N<=len(frames)<=MAX_BATCH or len(set(sharp))<4 or not 2<=len(reasons)<=10 or
            not original or any(f.shape!=(1280,720,3) for f in frames)):
        return 1
    rects=[]
    weak=[]
    for why,mode,kind,confidence,x,y,w,h,changed in reasons:
        # A high zoom level can turn a tiny moving highlight into a single
        # character. Never resolve it by confidence alone.
        if why==1 and kind==1 and not confidence and w*h==changed and 0<w<=13 and 0<h<=13:
            weak.append([mode,kind,confidence,x,y,w,h])
            continue
        # Unlabelled low-confidence glyphs on moving artwork are checked
        # against the original uncut tokens and full screen below.
        if why==7 and kind==4 and 40<=confidence<65 and changed*3>=w*h and w<=44 and h<=44:
            continue
        if not (why==3 and kind==3 and mode in (6,11,26,31) and 40<=confidence<=100 and
                80<=x and x+w==120 and 105<=y and y+h<=150 and 0<h<=35 and not changed):
            return 2
        rect=[x,y,w,h]
        if rect not in rects:
            rects.append(rect)
    if not rects or len(weak)>1:
        return 2
    specks=[hit for _,hit in original if animated_speck(hit,moving)]
    if [list(hit[:7]) for hit in specks]!=weak:
        return 2
    # Check the actual written token and its uncut surroundings for
    # actionable words or signs, amounts and times. No text is persisted.
    risk=re.compile(r'[$€£¥₹₩%:@+=\-]|[0-9][.,][0-9]|buy|pay|price|cost|sell|watch|coin|diamond|gem|claim|refill|energy|stamina|shop|bonus|agree|accept|sign|confirm|login|reward|offer|purchase|free|spend|collect|subscription|sale|tap|send|order|choose|data|tracking|account|privacy|consent|trial|tickets?|coins?|payment|\bads?\b')
    def text_risk(hit):
        _,kind,_,x,y,w,h,word=hit
        if kind==1 or risk.search(word.lower()):
            return True
        if kind not in (2,3):
            return False
        # A stationary two-digit counter already proven on this same
        # batch is a protected region, even if a narrower pass reads
        # only its last digit. No new numeric label may nominate itself.
        if (kind==2 and numeric_form(word)==1 and [x,y,w,h] in anchors and
                80<=x and x+w==120 and 105<=y and y+h<=150 and 0<h<=35 and
                not moving[y:y+h,x:x+w].any()):
            return False
        return not (kind==3 and x>=80 and x+w==120 and y>=105 and h<=35 and
            y+h<=150 and not moving[y:y+h,x:x+w].any() and len(word)<=7 and
            len(re.findall('[0-9]',word))<=2 and not re.search('[a-z]{3,}',word.lower()))
    def diagnose_hit(hit):
        if report is None:
            return
        mode,kind,conf,x,y,w,h,token=hit
        # Return a coarse category for an already blocked diagnostic.
        # Never return the token, an amount, or an action proposal.
        category=next((i for i,pattern in enumerate((
            r'[$€£¥₹₩]',r'[0-9][.,:][0-9]',r'[%:@+=\-]',r'[a-z]{3,}',r'[0-9]{2,}',r'[0-9]'),1)
            if re.search(pattern,token.lower())),0)
        report['blockedRead']=[mode,kind,conf,x,y,w,h,int(moving[y:y+h,x:x+w].sum()),category]
    for _,hit in original:
        if hit not in specks and text_risk(hit):
            diagnose_hit(hit)
            return 3
    for x,y,w,h in rects+anchors:
        patch=frames[0][90+y:90+y+h,88+x:88+x+w]
        if (moving[y:y+h,x:x+w].any() or int(patch.max())>68 or
                any(not np.array_equal(patch,f[90+y:90+y+h,88+x:88+x+w]) for f in frames[1:])):
            return 4
    f=frames[sharp[-1]]
    grid=hand.geometry(f)
    found=hand.locate([f],grid) if grid else []
    if len(found)!=1:
        return 5
    first,second,a,b,_=found[0]
    if first[0]!=second[0] or first[1]+1!=second[1]:
        return 5
    ring=spotlight(frames,sharp,grid,a,b)
    if not ring:
        return 6
    checks={sharp[0],sharp[-1]}
    checks.update(i for i,hit in original if hit in specks)
    for i in sorted(checks):
        for hit in read(frames[i],False,True,margin=60,scale=2):
            if text_risk(hit):
                diagnose_hit(hit)
                return 7
    extra=[r for r in rects if r not in anchors]
    if len(anchors)+len(extra)>12:
        return 8
    anchors.extend(extra)
    return [*first,*second,*ring]


# Words that can change the meaning or cost of a nominated action. Run on
# both the clipped observations and the wider-context reads. A changing HUD
# numeral alone is not a reason to select any action.
CONTROL = re.compile(
    r'[$€£¥₹₩%]|[0-9][.,:][0-9]|[+-][0-9]|[0-9](?:usd|hkd|cny|eur|gbp|元)|'
    r'buy|pay|price|cost|sell|watch|coin|diamond|gem|claim|refill|energy|stamina|'
    r'shop|bonus|agree|accept|sign|confirm|login|reward|offer|purchase|free|spend|'
    r'collect|subscrib|subscription|sale|tap|send|order|choose|data|tracking|'
    r'account|privacy|consent|trial|ticket|upgrade|billing|checkout|verify|id\b|'
    r'\b(?:ads?|ok|yes|usd|hkd|cny|eur|gbp)\b|@',re.IGNORECASE)


def clipped_positive(word):
    # The +/- classification alone is insufficient. Distinguish brackets
    # or punctuation at the end of a truncated OCR box from real units.
    if (len(word)>14 or re.search(r'[-−–@%$€£¥₹₩￥:/=]|[a-z]{2,}|[0-9][smhdx]|[x][0-9]',word.lower())
            or CONTROL.search(word.replace('+','')) or word.count('+')!=1):
        return
    match=re.search(r'\+([0-9]{1,2})(?![0-9])',word)
    if not match or re.search('[0-9]',word[:match.start()]+word[match.end():]):
        return
    return match[1]


def inactive_layer(frames,sharp,moving,original,anchors,read=readings,report=None):
    """Independent positive test for a spotlighted, free merge demonstration.

    The overlays and the teaching bubble are inspected separately, on the
    intact frame. Never infer a price, instruction or target from a digit
    cut in half by a diagnostic crop. No text or coordinates leave this
    process except the same pair already measured on the actual board.
    """
    if (not N<=len(frames)<=MAX_BATCH or len(set(sharp))<4 or not original or
            any(f.shape!=(1280,720,3) for f in frames)):
        return 1
    # Every pixel of the animation AND its surround must remain on the
    # dimmed plane. A single new bright pixel anywhere here rejects it.
    if any(int(f[80:250,76:232].max())>68 for f in frames):
        return 2
    # A clipped edge reading must also lie over the same static artwork in
    # separate frames. Freeze it independently of the OCR transcription.
    static={}
    signed=[]
    def reject(code):
        if report is not None:
            report['badgeHold']=code
        return 3
    for k,hit in original:
        _,kind,conf,x,y,w,h,word=hit
        if kind==1:
            return reject(1)
        if CONTROL.search(word):
            plus=clipped_positive(word)
            if not plus:
                if not re.search(r'\+[0-9]',word):
                    return reject(2)
                if CONTROL.search(word.replace('+','')):
                    return reject(3)
                if re.search(r'[-−–@%$€£¥₹₩￥:/=]',word):
                    return reject(4)
                if re.search(r'[a-z]',word.lower()):
                    return reject(5)
                return reject(6)
            if not (kind in (2,3) and x+w==120 and y>=100 and y+h<=150):
                return reject(7)
            signed.append((k,hit,plus))
        if (kind in (2,3) and conf>=60 and 80<=x and x+w==120 and
                y>=105 and 0<h<=35 and y+h<=150 and not moving[y:y+h,x:x+w].any()):
            static.setdefault((x,y,w,h),set()).add(k)
    pins=[list(r) for r,indices in static.items() if len(indices)>=2]
    if not pins:
        return 4
    if signed:
        # A larger crop must prove that no price/charge is present. Demand
        # the same signed badge on two frames with immutable actual pixels.
        # Different segmentation widths can attach border pixels to the
        # same numeral. Require a repeated stationary core common to every
        # reading. Lock the union of *all* stationary extents, not just one
        # high confidence OCR rectangle. The value is not used to act.
        seen={}
        stable=set()
        for k,(_,_,conf,x,y,w,h,_),value in signed:
            key=(x,y,w,h)
            if seen.setdefault(key,value)!=value:
                return reject(8)
            if not any(abs(py-y)<=2 and abs(py+ph-y-h)<=2 and min(w,pw)>=8 for px,py,pw,ph in pins):
                return reject(9)
            if x>=80 and y>=105 and h<=35 and not moving[y:y+h,x:x+w].any():
                stable.add(k)
                if list(key) not in pins:
                    pins.append(list(key))
        if len(stable)<2:
            return reject(10)
        if len(set(seen.values()))>1 and not (len(stable)==3 and
            all(list(rect) in pins for rect in seen) and len({(y,h) for _,y,_,h in seen})==1):
            return reject(11)
    for x,y,w,h in anchors+pins:
        area=np.s_[90+y:90+y+h,88+x:88+x+w]
        if any(not np.array_equal(frames[0][area],f[area]) for f in frames[1:]):
            return 4
    current=frames[sharp[-1]]
    grid=hand.geometry(current)
    pairs=hand.locate([current],grid) if grid else []
    if len(pairs)!=1:
        return 5
    first,second,a,b,_=pairs[0]
    if first[0]!=second[0] or first[1]+1!=second[1]:
        return 5
    measured=spotlight(frames,sharp,grid,a,b,report=report)
    if not measured or measured[0]<85 or measured[1]>68:
        return 6
    # Reject any payment, account, timer, or action label seen with wider
    # context. Unlike the magnified edge diagnostic, never reject a pure
    # counter solely because the background animation crosses its OCR box.
    for k in sorted({sharp[0],sharp[-1]} | {k for k,_,_ in signed}):
        if any(hit[1]==1 or CONTROL.search(hit[-1]) for hit in
               read(frames[k],False,True,margin=60,scale=2)):
            return 7
    extra=[r for r in pins if r not in anchors]
    if len(anchors)+len(extra)>12:
        return 8
    anchors.extend(extra)
    return [*first,*second,*measured]


def settled_views(frames, sharp):
    """Sample by local motion, before looking at any OCR results.

    Keep the first and last clear views. The middle probe covers the central
    half of the clear sequence. A three-frame window can prefer a settled
    pose to a transition. The entire batch is still used for movement,
    mask, aperture, control and immutable-pixel checks.
    """
    mid=len(sharp)//2
    default=sharp[mid]
    def change(k):
        if not 0<k<len(frames)-1:
            return 25500
        crop=np.s_[90:240,88:208]
        # The busier of the two neighbours limits stability. Use all three
        # channels so equal-luma colour changes cannot vanish.
        return round(max(float(cv.absdiff(frames[k][crop],frames[j][crop]).mean())
                         for j in (k-1,k+1))*100)
    lower=max(1,len(sharp)//4)
    pool=sharp[lower:len(sharp)-lower]
    scores={k:change(k) for k in pool}
    choice=min(pool,key=lambda k:(scores[k],abs(k-default),-k))
    if scores[default]-scores[choice]<max(10,round(.15*scores[default])):
        choice=default
    return [sharp[0],choice,sharp[-1]], [len(sharp),scores[default],scores[choice],int(choice!=default)]


def pulse_test(frames, sharp, check_text=text_risk, check_buttons=buttons, consensus=False, report=None):
    stack = np.stack([f[90:240,88:208] for f in frames])
    hi,lo=stack.max(axis=0),stack.min(axis=0)
    delta=(hi-lo).max(axis=2)
    moving=(delta>0)
    ink=int(hi[moving].max()) if moving.any() else 0
    tests=[len(sharp), int(moving.sum()), int(delta.max()), ink, 0, 0]
    stack.fill(0)
    hi.fill(0)
    lo.fill(0)
    if not 3<=len(sharp)<=MAX_BATCH or not 2500<=tests[1]<=15900 or not 8<=tests[2]<=64 or ink>154:
        return False, tests
    if consensus:
        reasons,anchors,original=[],[],[]
        indices,settle=settled_views(frames,sharp)
        if report is not None:
            report['settle']=settle
        # Moving a probe is never permission to skip a safety alert. Still
        # inspect the old middle frame for units, amounts and controls.
        if settle[3]:
            middle=frames[sharp[len(sharp)//2]]
            if any(hit[1]==1 or (CONTROL.search(hit[-1]) and not clipped_positive(hit[-1]))
                   for extra in (False,True) for hit in readings(middle,extra,True)) or any(
                    hit[1]==1 or CONTROL.search(hit[-1]) for hit in readings(middle,False,True,margin=60,scale=2)):
                tests[4]=1
                return False,tests
        def recorded(f,extra,raw):
            index=next(k for k in indices if frames[k] is f)
            for hit in readings(f,extra,raw):
                original.append((index,hit))
                yield hit
        tests[4]=int(stable_text(frames,indices,moving,read=recorded,
                                  reasons=reasons,anchors=anchors if report is not None else None))
        if report is not None:
            if tests[4] and reasons and ink<=66 and len(sharp)>=4:
                # Measure the interactive area before interpreting incidental
                # numbers in a magnified background. This measurement never
                # replaces the full-frame guards or the real gesture.
                layer=inactive_layer(frames,sharp,moving,original,anchors,report=report)
                if isinstance(layer,list):
                    report['spotlight']=layer
                    report['isolated']=True
                    code=0
                else:
                    report['layerHold']=layer
                    report['warnings']=warning_summary(original,moving)
                    report['signs']=[int(any(re.search(r'\+[0-9]',h[-1]) for _,h in original)),
                                     int(any(re.search(r'-[0-9]',h[-1]) for _,h in original))]
                    # Neither an explicit control nor a price on an uncut
                    # reading can be overruled by another magnification.
                    blocked=layer==7 or any((h[1]==1 or CONTROL.search(h[-1])) and
                        not animated_speck(h,moving) for _,h in original)
                    code=7 if blocked else contextual_counter(frames,indices,moving,reasons,original,anchors)
                if code in (2,3):
                    evidence=protected_background(frames,sharp,moving,reasons,original,anchors,report=report)
                    if isinstance(evidence,list):
                        report['spotlight']=evidence
                        code=0
                    else:
                        report['edgeHold']=evidence
                report['contextCode']=code
                if code==0:
                    tests[4]=0
            if reasons and tests[4]:
                report['occlusion']={'stage':'measured','signals':reasons[:12]}
            if anchors:
                report['anchors']=anchors
    for k in (sharp[0],sharp[-1]):
        f=frames[k]
        if not consensus:
            tests[4]+=int(check_text(f))
        tests[5]+=int(any(x<208 and x+w>88 and y<240 and y+h>90 for x,y,w,h,_ in check_buttons(f)))
    return not tests[4] and not tests[5], tests


def fading_support(frames, base, k, a, b, full):
    """A boundary frame needs an observed full pointer in the same batch.

    The afterimage must be a weak version of that actual pointer. New text,
    global fades, a moving item, and unrelated dark/light blocks do not have
    the same signed colour changes on the same set of pixels.
    """
    area=np.s_[a[1]-20:a[1]+125,a[0]-20:b[0]+128]
    baseline=base[area].astype(np.float32)
    faint=frames[k][area].astype(np.float32)-baseline
    support=np.max(np.abs(faint),axis=2)>0
    for j in full:
        if hand.pointer(frames[j],a,b) is None:
            continue
        stroke=frames[j][area].astype(np.float32)-baseline
        active=np.max(np.abs(stroke),axis=2)>22
        count=int((active & support).sum())
        if count<.70*int(support.sum()) or count<.70*int(active.sum()):
            continue
        length=float(np.sqrt((faint*faint).sum()*(stroke*stroke).sum()))
        if length>0 and float((faint*stroke).sum())>=.65*length:
            return True
    return False


def clear_samples(frames,sharp,a,b):
    """Keep actual byte-identical clear views outside the verified HUD.

    A lone sandwiched afterimage may be omitted. At a boundary or with two
    faint samples we additionally require physical support from the full
    pointer. The device still has to reproduce an exact retained view.
    """
    if len(sharp)<4:
        return sharp
    groups={}
    for k in sharp:
        f=frames[k]
        digest=hashlib.sha256()
        for area in (f[:90],f[90:240,:88],f[90:240,208:],f[240:]):
            digest.update(area.tobytes())
        groups.setdefault(digest.digest(),[]).append(k)
    if not 2<=len(groups)<=3:
        return sharp
    ordered=sorted(groups.values(),key=len,reverse=True)
    kept=ordered[0]
    dropped=[k for group in ordered[1:] for k in group]
    if len(dropped)>2 or len(kept)<3:
        return sharp
    bracketed=len(dropped)==1 and kept[0]<dropped[0]<kept[-1]
    if not bracketed and (len(kept)<4 or len(frames)<N):
        return sharp
    full=[i for i in range(len(frames)) if i not in sharp]
    base=frames[kept[0]]
    for k in dropped:
        d=cv.absdiff(base,frames[k]).max(axis=2)
        d[90:240,88:208]=0
        x,y,w,h,n=hull(d>0)
        if not (a[0]-15<=x<=b[0]+18 and a[1]-18<=y<=a[1]+20 and
                x+w<=b[0]+125 and y+h<=a[1]+125 and 58<=w<=132 and 58<=h<=132 and
                2000<=n<=14000 and n>=w*h*.35 and d.max()<=12):
            return sharp
        if not bracketed and not fading_support(frames,base,k,a,b,full):
            return sharp
    return kept


def clear_match(frames, video, hashes, inspect=hand.inspect, pulse=False, verify=pulse_test):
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
    # A lone clear frame is useful evidence, but has no reference frame.
    if not adjacent:
        return out
    out['near'] = [0]*6 if raw['identical']>=2 else min(
        difference(frames[i],frames[j],a,b) for i,j in adjacent)
    sharp = [k for k,(s,e,t) in zip(slots,out['score']) if s>=95 and e<=9 and t<=9]
    if pulse and raw['stage']=='animation' and len(sharp)>=4:
        retained=clear_samples(frames,sharp,a,b)
        if len(retained)<len(sharp):
            out['faint']=True
            sharp=retained
    if len(sharp)>=2:
        out['zones']=zones([frames[k] for k in sharp],grid,a,b,out['rect'])
    if pulse and raw['stage']=='animation' and len(sharp)>=3:
        z=out['zones']
        x,y,w,h,n=z['bounds'][0]
        if (len(z['parts'])!=1 or x<88 or x>98 or y<90 or y>99 or x+w>208 or y+h>240 or
                w<96 or h<120 or n!=z['regions'][0] or any(z['regions'][1:])):
            return out
        okay,out['pulse']=verify(frames,sharp)
        if not okay:
            out['stage']='decoration'
            return out
        out['slots']=sharp
        i,j=sharp[0],sharp[-1]
    elif raw['stage']=='tracked':
        # In the normal case require even the PNG encoding to be identical.
        matches = [(i,j) for i in slots for j in slots if i<j and hashes[i]==hashes[j]]
        if not matches:
            out['stage']='encoding'
            return out
        i,j = max(matches,key=lambda p:p[1])
    else:
        return out
    frame=frames[j]
    out['stage']='conflict'
    if (not hand.equivalent(grid,hand.geometry(frame)) or
            ('pulse' not in out and not np.array_equal(frames[i],frame)) or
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
    for f in frames:
        delta=cv.absdiff(frame,f).max(axis=2)
        delta[a[1]-50:a[1]+125,a[0]-50:b[0]+125]=0
        if 'pulse' in out:
            # These channels are bounded independently for *all* samples.
            delta[90:240,88:208]=0
        if int((delta>32).sum())>120 or ('pulse' in out and int(delta.max())>0):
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


def analyze(stream, pulse=False, survey=False, consensus=False, batch=N):
    require(batch==N or (consensus and pulse and not survey and N<batch<=MAX_BATCH))
    frames, hashes = [], []
    try:
        for i in range(batch):
            data,frame = packet(stream)
            frames.append(frame)
            hashes.append(hashlib.sha256(data).digest())
            if i in (0,batch-1) and not hand.unguarded(data):
                return {'stage':'guard'}
        video = stream.read(4*1024**2+1)
        require(len(video)<=4*1024**2)
        report={}
        result=clear_match(frames,video,hashes,pulse=pulse,
            verify=lambda batch,sharp:pulse_test(batch,sharp,consensus=consensus,report=report))
        result.update(report)
        if survey:
            result['probe']=decoration_survey(frames)
        if result['stage']=='ready':
            # OCR the exact selected frame, independently of the endpoints.
            for index in result['indices']:
                data = cv.imencode('.png',frames[index])[1].tobytes()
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
    covered=0
    last=None
    for i,f in enumerate(frames):
        if not hand.equivalent(grid,hand.geometry(f)):
            continue
        x,y = points[0]
        u,v = points[1]
        if hand.pointer(f,[min(x,u),y],[max(x,u),v]) is not None:
            covered+=1
            continue
        last=i
        source,target = [signature(f,p) for p in points]
        dist = sum(abs(a-b) for a,b in zip(profiles[1][3:],target[3:]))
        similar = compare(f,points[0],points[1])[0]
        # Recognize only an empty, nearly flat source and a new coloured item.
        vacant=source[1]<=12 and source[2]<=4 and source[0]>=45
        fresh=(target[1]>=20 and target[2]>=9 and dist>=14 and similar<65)
        samples.append([int(vacant),int(fresh),source[1],source[2],target[1],target[2],dist,similar])
    if len(samples)<2:
        # Only an uninterrupted view of this lattice under the moving
        # pointer warrants a second passive look. No votes to cherry-pick.
        return {'stage':'obscured','samples':samples,
                'pointerOnly':covered==len(frames)==6}
    stable=max(s[5] for s in samples)-min(s[5] for s in samples)<=6
    if stable and all(s[0] and s[1] for s in samples):
        stage='source-clear-target-changed'
    elif all(s[-1]>=90 for s in samples):
        stage='same-pair'
    else:
        stage='uncertain'
    # The frame index is transient and meaningful only within this batch.
    return {'stage':stage,'samples':samples,'frame':last}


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
        batch=N
        if len(sys.argv)==3 and sys.argv[1]=='consensus':
            require(re.fullmatch(r'[12][0-9]|30',sys.argv[2]))
            batch=int(sys.argv.pop())
        require(not sys.stdin.isatty() and not sys.stdout.isatty() and sys.argv[1:] in ([],['post'],['pulse'],['probe'],['consensus'],['explain']))
        result=diagnose(sys.stdin.buffer) if sys.argv[1:]==['explain'] else post(sys.stdin.buffer) if sys.argv[1:]==['post'] else analyze(
            sys.stdin.buffer,sys.argv[1:] in (['pulse'],['probe'],['consensus']),sys.argv[1:]==['probe'],
            sys.argv[1:]==['consensus'],batch=batch)
        print(json.dumps(result,separators=(',',':')))
    except Exception:
        print('{"stage":"unavailable"}')
