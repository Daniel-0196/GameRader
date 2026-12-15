"""Local measurements for the main entry CTA only. This is never a policy."""
import cv2 as cv
import numpy as np

CHOICES=['blank','other','accept','agree','i-agree','i-accept','accept-play','agree-play',
         'play','start','continue','accept-all','agree-all','yes','ok','got-it','confirm','next',
         'agree-continue','accept-continue']


def unique_button(layouts,buttons):
    candidates=[r[:4] for r in buttons if 480<r[1]<1180 and 145<=r[2]<=620 and r[3]>=48]
    if len(candidates)==1:
        return 1,candidates[0]
    if candidates:
        return 0,None
    anchors=[]
    for p in layouts:
        words=[r[1:5] for r in p['labels'] if r[0] in ('play','start') and r[5]>=82 and r[2]>=480]
        if len(words)!=1:
            return 0,None
        anchors.append(words[0])
    if len(anchors)!=2 or max(abs(a-b) for a,b in zip(*anchors))>6:
        return 0,None
    x,y,w,h=anchors[0]
    if not(28<=w<=240 and 12<=h<=92 and x>=24 and x+w<=696 and y+h<=1264):
        return 0,None
    return 2,[x-20,y-12,w+40,h+24]


def letters(mask):
    # Remove only border-connected highlights after detecting clipping. Keep
    # every interior stroke, including dots and extra letters outside the centre.
    H,W=mask.shape
    _,label,stats,_=cv.connectedComponentsWithStats(mask)
    valid=[]
    ignored=0
    for idx,(x,y,w,h,area) in enumerate(stats[1:],1):
        if area<4:
            continue
        if min(x,y,W-x-w,H-y-h)<=1 or h>.9*H or w>.92*W:
            ignored+=int(area>38)
            continue
        if area>=8 and h>=max(3,H*.05):
            valid.append(idx)
    if not valid:
        return
    shape=np.isin(label,valid)
    x,y,w,h=cv.boundingRect(shape.astype(np.uint8))
    if w<18 or h<8:
        return
    return [x,y,w,h],np.uint8(shape)*255,len(valid),min(20,ignored)


def refine(frame,layouts,buttons,reader=None):
    from notice_view import run
    read=reader or run
    kind,box=unique_button(layouts,buttons)
    if not box:
        return
    x,y,w,h=box
    patch=frame[y:y+h,x:x+w]
    if patch.shape[:2]!=(h,w):
        return
    light=patch.min(axis=2)
    probes=[]
    for threshold in [220,184,246]:
        guess=letters(np.uint8(light>=threshold))
        if not guess:
            continue
        (a,b,c,d),mask,n,edge=guess
        center=abs(a+c*.5-w*.5)<=w*.16 and abs(b+d*.5-h*.5)<=h*.24
        shape=bool(center and c<=.90*w and d<=.78*h and 2<=n<=18)
        if not shape:
            probes.append([0,0,0,min(64,n),edge,0])
            continue
        glyphs=255-mask[b:b+d,a:a+c]
        sample=cv.resize(glyphs,None,fx=3,fy=3,interpolation=cv.INTER_CUBIC)
        sample=cv.copyMakeBorder(sample,36,36,36,36,cv.BORDER_CONSTANT,value=255)
        parsed=read(cv.imencode('.png',sample)[1].tobytes(),7)[0]
        key=parsed['choice']
        probes.append([CHOICES.index(key) if key in CHOICES else 1,int(parsed['conf']),
                       min(30,parsed['words']),min(64,n),edge,1])
    # Distinguish body mentions from text that sits inside the actual button.
    registered=[]
    for p in layouts:
        labels=[r for r in p['labels'] if x<=r[1] and r[1]+r[3]<=x+w and y<=r[2] and r[2]+r[4]<=y+h]
        r=labels[0] if len(labels)==1 else None
        registered.append([CHOICES.index(r[0]) if r and r[0] in CHOICES else 1 if labels else 0,
                           max(0,r[5]) if r else 0, min(30,r[6]) if r else 0])
    return {'basis':kind,'probes':probes,'registered':registered}
