"""Offline startup-screen evidence. Never emit OCR text, account identifiers or images."""
import json
import re
import subprocess
import sys
import cv2 as cv
import numpy as np
import confirm_shape
from agent_candidates import candidates
from merge_cue import candidate as merge_candidate

LABELS = ('accept','agree','consent','confirm','continue','ok','start','next','cancel','skip','decline','login','allow','play','sign','tap','touch','download')
FLAGS = {
    'terms':r'\bterms?\b', 'privacy':r'\bprivacy\b', 'service':r'\bservice[s]?\b',
    'policy':r'\bpolic(?:y|ies)\b', 'agreement':r'\bagreements?\b',
    'use':r'\buse\b', 'review':r'\b(?:review|read|acknowledge|understand)\b',
    'age':r'\b(?:age|born|birth|adult|minor|parent\w*|years?|older|least|over [0-9]+)\b',
    'tracking':r'\b(?:tracking|ads?|personalized|personalised|advertis\w*|marketing|offers?|promotional|partners?|optional|notifications?|permissions?|analytics)\b',
    'connect':r'\b(?:connect|log ?in|sign ?in|link|register|google|facebook|profile|account|apple|cloud|bind|sync)\b',
    'purchase':r'\b(?:pay|payment|buy|purchase\w*|price|premium|trial|subscribe|subscription|billing|checkout|shop|coins?|gem[s]?|cash)\b|[$€£¥]',
    'verify':r'\b(?:password|verify|verification|code|captcha|security|restricted|suspended|banned|delete|overwrite|replace|restore|progress|save)\b',
    'privacy-risk':r'@|\b(?:uid|id|user|e-?mail|phone|nickname)\b|\d{5}',
    'loading':r'\b(?:loading|downloading|installing|connecting|retry|updating)\b',
    'resource':r'\b(?:download|resources?|mb|gb|update|additional)\b',
    'play':r'\b(?:play|start|tutorial|order|merge|drag|tap|touch|swipe|story|continue)\b',
    'legal':r'\b(?:legal|eula|notice|conditions)\b', 'button':r'\b(?:click\w*|tapp\w*|button|press\w*)\b',
    'accepted':r'\b(?:accept\w*|consent\w*|agree|agreed)\b',
    'data':r'\b(?:data|collect\w*|personal|process\w*|sharing)\b',
    'settings':r'\b(?:settings|manage|options|choices|preferences|customize)\b',
}
def ocr(data, mode, scale=1, offset=(0,0), *, regions=None):
    out=subprocess.run(['/usr/bin/tesseract','stdin','stdout','-l','eng','--psm',str(mode),'tsv'],
        input=data,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=7,check=True,
        env={'LANG':'C.UTF-8','OMP_THREAD_LIMIT':'1','PATH':'/usr/bin:/bin'})
    if len(out.stdout)>256*1024:
        raise ValueError()
    return parse(out.stdout.decode('utf8'),scale,offset,regions=regions)

# Diagnostics only. Keep confidence buckets and the role of a label, never
# a detected value, identity, action location or the recognized sentence.
BARRIERS={
    'amount': r'(?:[$€£¥]\s*[0-9]|[0-9]\s*[$€£¥])', 'symbol':r'[$€£¥]',
    'store':r'\b(?:shop|buy|pay|price|payment|purchase\w*|billing|checkout|costs?|spend\w*)\b',
    'subscription':r'\b(?:subscribe|trial|premium|subscription)\b',
    'balance':r'\b(?:coins?|gems?|cash|diamonds?|tickets?)\b',
    'energy':r'\b(?:energy|refill|stamina)\b',
    'time':r'\d+:\d+|\b(?:remaining|minutes?)\b',
    'promotion':r'\b(?:rewards?|claim|ads?|watch)\b',
    'data':r'\bdata\b','personal':r'\bpersonal\b',
    'collect':r'\bcollect\w*\b','process':r'\bprocess\w*\b','sharing':r'\bshar\w*\b',
    'choice':r'\b(?:optional|manage|settings|choices?|preferences?|customize|decline|permission\w*)\b',
    'third-party':r'\b(?:third|partners?|personalized|personalised|tracking|marketing|advertis\w*)\b',
    'document':r'\b(?:terms?|service|privacy|policy|agreement)\b',
    'accept':r'\baccept\b','agree':r'\bagree\b','play':r'\bplay\b','begin':r'\bstart\b'
}


def evidence(words):
    result=[]
    for name,pattern in BARRIERS.items():
        found=[e for e in words if re.search(pattern,e[0])]
        if not found:
            continue
        token,box,conf,line=max(found,key=lambda value:value[2])
        peers=sum(v[3]==line for v in words)
        result.append([name,2 if conf>=82 else 1 if conf>=45 else 0,int(peers==1)])
    return result


def parse(tsv,scale=1,offset=(0,0),*,regions=None):
    words=[]
    for line in tsv.splitlines()[1:]:
        parts=line.split('\t',11)
        if len(parts)!=12 or parts[0]!='5':
            continue
        x,y,w,h=(round(int(v)/scale) for v in parts[6:10])
        x+=offset[0]
        y+=offset[1]
        if not (w and h):
            continue
        txt=parts[11].lower().strip()
        if not txt:
            continue
        if not 0<=x<x+w<=720 or not 0<=y<y+h<=1280:
            raise ValueError()
        if regions is not None:
            regions.append((x,y,w,h))
        words.append((txt,(x,y,w,h),int(float(parts[10])),tuple(parts[1:5])))
    content=' '.join(w[0] for w in words)
    flags=[key for key,pattern in FLAGS.items() if re.search(pattern,content)]
    items=[]
    for token,box,confidence,ln in words:
        key=token.strip('.,!? :;~"\'“”()[]')
        if key not in LABELS:
            continue
        others=[w for w in words if w[3]==ln]
        items.append([key,*box,confidence,len(others)])
    standard=bool(re.fullmatch(r'[\W_]*terms of use[\W_]+(?:and )?privacy notice[\W_]*(?:agree[\W_]*)?',content))
    docs=all(re.search(r'\b'+w+r'\b',content) for w in ['terms','use','privacy','notice'])
    extra=bool(re.search('[a-z0-9]{2,}',re.sub(r'\b(?:agree|accept)\b','',content)))
    google=bool(re.fullmatch(r'sign in with google[.!]?',content))
    story=bool(re.fullmatch(r'(?:tap|touch)(?: the screen| anywhere)? to continue[.!]?',content)
               and all(82<=w[2]<=100 and w[3]==words[0][3] for w in words))
    merge='none'
    if re.fullmatch(r'merge (?:(?:the|these) )?(?:two )?(?:same|identical|matching) (?:items|objects)[.!]?',content):
        merge='same'
    if re.fullmatch(r'drag (?:one|this|the) item onto the other (?:identical |matching )?item(?: to merge)?[.!]?',content):
        merge='drag'
    spend=bool(re.search(r'[$€¥£]|\b(?:costs?|spend\w*|rewards?|coins?|price|free trial|ads?|refill|stamina|energy|diamonds?|gems?|watch|remaining|minutes?|buy|claim|pay|tickets?)\b|\d+:\d+',content))
    return {'flags':flags,'words':min(len(words),500),'labels':items[:12],'standard':standard,'evidence':evidence(words),
            'documents':docs,'extra':extra,'exactGoogle':google,'exactStory':story,'spend':spend,'mergeCue':merge}

def region(frame,mode,x,y,w,h,white=False):
    part=frame[y:y+h,x:x+w]
    if white:
        part=cv.bitwise_not(cv.inRange(part,(186,186,186),(255,255,255)))
    else:
        part=cv.cvtColor(part,cv.COLOR_BGR2GRAY)
    part=cv.resize(part,None,fx=2,fy=2,interpolation=cv.INTER_CUBIC)
    return ocr(cv.imencode('.png',part)[1].tobytes(),mode,2,(x,y))

def surface(frame, layouts, buttons):
    """Whole-frame counters only, independent of context or gesture recognition."""
    if frame.shape!=(1280,720,3) or frame.dtype!=np.uint8 or len(layouts)!=2:
        raise ValueError()
    gray=cv.cvtColor(frame,cv.COLOR_BGR2GRAY)
    sat=cv.cvtColor(frame,cv.COLOR_BGR2HSV)[:,:,1]
    edges=cv.Canny(gray,48,110)
    target=sum(480<y<1180 and 145<=w<=620 and h>=48 for x,y,w,h,_ in buttons)
    return [round(float(gray.mean())), round(float(gray.std())),
            round(float((gray<12).mean())*100), round(float((gray>=240).mean())*100),
            round(float(((gray>=24)&(sat>72)).mean())*100), round(float((edges!=0).mean())*1000),
            min(99,layouts[0]['words']),min(99,layouts[1]['words']),min(12,target)]


def examine(data):
    if not data.startswith(b'\x89PNG\r\n\x1a\n') or len(data)>10*1024**2:
        raise ValueError()
    frame=cv.imdecode(np.frombuffer(data,np.uint8),cv.IMREAD_COLOR)
    if frame is None or frame.shape!=(1280,720,3):
        raise ValueError()
    layouts=[ocr(data,i) for i in (11,6)]
    boxes=confirm_shape.detect(data)['buttons']
    detail=[]
    for x,y,w,h,color in boxes:
        if 480<y<1180 and 145<=w<=620 and h>=48 and len(detail)<3:
            for white in (False,True):
                r=region(frame,7,x+6,y+5,w-12,h-10,white)
                detail.append([r['words'],r['labels'][:2],r['extra']])
    summary={'layouts':layouts,'buttons':boxes,'detail':detail}
    kind,box=candidates(summary)
    summary.update({'kind':kind,'box':box})
    if kind=='blocked' and any(set(p['flags']) & {'data','purchase','accepted'} for p in layouts):
        from entry_form import refine
        extra=refine(frame,layouts,boxes)
        if extra:
            summary['notice']=extra
    if kind=='unknown' and layouts[0]['mergeCue']!='none':
        pair=merge_candidate(frame,summary)
        if pair:
            summary.update({'kind':'merge','box':pair})
    if summary['kind']=='unknown':
        summary['surface']=surface(frame,layouts,boxes)
    return summary

if __name__=='__main__':
    try:
        cv.setNumThreads(1)
        print(json.dumps(examine(sys.stdin.buffer.read(10*1024**2+1)),separators=(',',':')))
    except Exception:
        print('{"error":"unavailable"}')
