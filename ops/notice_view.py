"""Read-only characterization of ambiguous entry screens. No OCR text or coordinates in output."""
import json
from pathlib import Path
import re
import struct
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cv2 as cv
import numpy as np
from confirm_shape import decode, candidates
from entry_screen import FLAGS, BARRIERS

TOPICS = {
    'notice': r'\b(?:terms?|privacy|policy|agreement|legal|personal|process\w*|collect\w*)\b',
    'optional':r'\b(?:optional|tracking|targeted|personalized|personalised|notification\w*|allow|ad|ads|advertis\w*|marketing|analytics|offers?|partner\w*|share\w*|sharing|third|vendor\w*|preferences|manage|choice\w*|cookies|settings|opt.in|decline|permissions?)\b',
    'sensitive':r'\b(?:age|parent\w*|birthday|born|years|location|gender|profile|email|save|restore|overwrite|verification|alias|name|passcode|id)\b|@|\d{5}',
    'account':FLAGS['connect'],
    'amount':BARRIERS['amount'],
    'symbol':BARRIERS['symbol'],
    'store':FLAGS['purchase'].split('|[$')[0],
    'rule':r'\b(?:understand|acknowledge\w*|by (?:press\w*|tapp\w*|click\w*)|continue|confirm)\b',
    'agree':r'\b(?:accept|agreed?|consent)\b',
    'data':r'\b(?:collect\w*|personal|process\w*|sharing|data)\b',
    'play':r'\b(?:play|start)\b',
    'cost':r'\b(?:energy|costs?|spend\w*|claim|reward\w*|trial|watch|stamina|refill|gems?|coins?)\b'
}

CTA = {'accept':'accept','agree':'agree','i agree':'i-agree','i accept':'i-accept',
       'accept and play':'accept-play','agree and play':'agree-play','play':'play','start':'start',
       'continue':'continue','accept all':'accept-all','agree to all':'agree-all',
       'yes':'yes','ok':'ok','got it':'got-it','confirm':'confirm','next':'next',
       'agree and continue':'agree-continue','accept and continue':'accept-continue'}


def info(tsv):
    words=[]
    for line in tsv.splitlines()[1:]:
        r=line.split('\t',11)
        if len(r)!=12 or r[0]!='5' or not r[11].strip():
            continue
        words.append((r[11].lower().strip(),max(0,int(float(r[10]))),[int(v) for v in r[6:10]]))
    content=' '.join(w[0] for w in words)
    flags=[key for key,pattern in TOPICS.items() if re.search(pattern,content)]
    key=content.replace('&',' and ').strip(' .!|')
    key=' '.join(key.split())
    return {'choice':CTA.get(key,'other' if key else 'blank'),
            'words':min(500,len(words)),'conf':min([w[1] for w in words] or [0]),'tags':flags},words


def run(raw,mode):
    result=subprocess.run(['/usr/bin/tesseract','stdin','stdout','-l','eng','--psm',str(mode),'tsv'],
        input=raw,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=3,check=True,
        env={'LANG':'C.UTF-8','PATH':'/usr/bin:/bin','OMP_THREAD_LIMIT':'1'})
    return info(result.stdout.decode('utf8'))


def crop_readings(frame,box,read=run):
    x,y,w,h=box[:4]
    if not (0<=x<x+w<=720 and 400<=y<y+h<=1280 and w>40 and h>20):
        return []
    a,b=round(w*.06),round(h*.12)
    patch=frame[y+b:y+h-b,x+a:x+w-a]
    gray=cv.cvtColor(patch,cv.COLOR_BGR2GRAY)
    letters=255-cv.inRange(patch,(180,180,180),(255,255,255))
    normal=cv.normalize(gray,None,0,255,cv.NORM_MINMAX)
    sharp=cv.threshold(normal,0,255,cv.THRESH_BINARY|cv.THRESH_OTSU)[1]
    options=[]
    for sample,mode in [(gray,7),(letters,7),(sharp,7),(normal,6)]:
        sample=cv.resize(sample,None,fx=3,fy=3,interpolation=cv.INTER_CUBIC)
        paper=int(np.median(sample))
        padded=cv.copyMakeBorder(sample,24,24,24,24,cv.BORDER_CONSTANT,value=paper)
        options.append(read(cv.imencode('.png',padded)[1].tobytes(),mode)[0])
    return options


def anchor(words):
    matches=[box for token,conf,box in words if token.strip('.,!') in ('play','start') and conf>=82 and box[1]>=480]
    if len(matches)!=1:
        return
    x,y,w,h=matches[0]
    if not (32<=w<=240 and 12<=h<=95):
        return
    l=max(0,x-24)
    t=max(400,y-12)
    return [l,t,min(720,x+w+24)-l,min(1280,y+h+12)-t]


def toggles(frame):
    # Count square outlines and circular switches large enough to be
    # independent choices near the left side of a dialog.
    crop=frame[280:1180,35:190]
    edges=cv.Canny(cv.cvtColor(crop,cv.COLOR_BGR2GRAY),60,130)
    seen=[]
    for c in cv.findContours(edges,cv.RETR_LIST,cv.CHAIN_APPROX_SIMPLE)[-2]:
        x,y,w,h=cv.boundingRect(c)
        if not (24<=w<=59 and 24<=h<=59 and .87<=w/h<=1.13 and .68*w*h<cv.contourArea(c)):
            continue
        cx,cy=x+w//2,y+h//2
        if all(abs(cx-u)+abs(cy-v)>12 for u,v in seen):
            seen.append((cx,cy))
    return min(20,len(seen))


def inspect_marks(frame,layouts,choice,read):
    # No raw strings, prices, crops or locations leave this process. Bound
    # work even when OCR fragments a dense page into hundreds of symbols.
    words=[w for _,items in layouts for w in items]
    marks=[w for w in words if re.search(TOPICS['symbol'],w[0])]
    if not marks:
        return
    def close(box,target,pad_x,pad_y):
        x,y,w,h=box[:4]
        u,v,a,b=target[:4]
        return x<u+a+pad_x and x+w>u-pad_x and y<v+b+pad_y and y+h>v-pad_y
    relation='unknown'
    if choice:
        relation=('inside' if any(close(b,choice,0,0) for _,_,b in marks)
                  else 'near' if any(close(b,choice,140,80) for _,_,b in marks) else 'apart')
    numbers=[box for token,_,box in words if re.search(r'[0-9]',token)]
    digits=any(close(m,n,110,24) for _,_,m in marks for n in numbers)
    probes=[]
    # Repeat both layouts on an enlarged context around the strongest
    # suspicion, retaining even a single disagreement as a possible risk.
    x,y,w,h=max(marks,key=lambda item:item[1])[2]
    if 0<=x<x+w<=720 and 0<=y<y+h<=1280 and w<=340 and h<=172:
        patch=frame[max(0,y-36):y+h+36,max(0,x-152):x+w+152]
        gray=cv.resize(cv.cvtColor(patch,cv.COLOR_BGR2GRAY),None,fx=2,fy=2,interpolation=cv.INTER_CUBIC)
        ink=cv.threshold(gray,0,255,cv.THRESH_BINARY|cv.THRESH_OTSU)[1]
        for sample in (gray,ink):
            data=cv.imencode('.png',sample)[1].tobytes()
            for mode in (11,6):
                details,tokens=read(data,mode)
                probes.append({'tags':details['tags'],
                    'digits':any(re.search(r'[0-9]',t) for t,_,_ in tokens),
                    'confidence':max([c for t,c,_ in tokens if re.search(TOPICS['symbol'],t)] or [0])})
    return {'relation':relation,'digits':digits,'probes':probes}


def page(frame,raw,read=run,detect=candidates):
    boxes=[b for b in detect(frame) if 480<b[1]<1180 and 145<=b[2]<=620 and b[3]>=48]
    layouts=[read(raw,m) for m in (11,6)]
    targets=[anchor(words) for _,words in layouts]
    choice,kind=None,'none'
    if len(boxes)==1:
        choice=boxes[0]
        kind='surface'
    elif not boxes and all(targets) and all(abs(a-b)<=6 for a,b in zip(*targets)):
        choice=targets[0]
        kind='word'
    readings=crop_readings(frame,choice,read) if choice else []
    price=[]
    for _,words in layouts:
        hits=[(conf,y) for token,conf,(_,y,_,_) in words if re.search(r'[$€£¥]',token)]
        price.append([min(12,len(hits)),max([conf for conf,_ in hits] or [0]),
                      int(any(y>500 for _,y in hits))])
    result={'labels':[l for l,_ in layouts],'controls':len(boxes),'squares':toggles(frame),
            'basis':kind,'button':readings,'symbols':price}
    marks=inspect_marks(frame,layouts,choice,read)
    if marks:
        result['marks']=marks
    return result,choice


def review(stream):
    frames=[]
    pages=[]
    targets=[]
    try:
        for i in range(2):
            n,=struct.unpack('>I',stream.read(4))
            if not 0<n<=6*1024**2:
                raise ValueError()
            raw=stream.read(n)
            f=decode(raw)
            if f is None:
                raise ValueError()
            frames.append(f)
            p,b=page(f,raw)
            pages.append(p)
            targets.append(b[:4] if b else None)
        if stream.read(1):
            raise ValueError()
        fixed=bool(targets[0] and targets[0]==targets[1])
        region=False
        if fixed:
            x,y,w,h=targets[0]
            region=np.array_equal(frames[0][y:y+h,x:x+w],frames[1][y:y+h,x:x+w])
        return {'stage':'measured','frames':pages,'sameFrame':np.array_equal(*frames),'sameRegion':bool(region)}
    finally:
        for f in frames:
            f.fill(0)


if __name__=='__main__':
    try:
        cv.setNumThreads(1)
        if sys.stdin.isatty() or sys.stdout.isatty() or len(sys.argv)!=1:
            raise ValueError()
        print(json.dumps(review(sys.stdin.buffer),separators=(',',':')))
    except Exception:
        print('{"stage":"unavailable"}')
