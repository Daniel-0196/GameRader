"""Local, CPU-only, one-token decisions. There is no server, socket or chat history."""
from pathlib import Path
import hashlib
import json
import os
import re
import resource
import stat
import subprocess
import sys
import tarfile
import time

ROOT=Path('observer/model-v1')
RUNTIME=('https://github.com/ggml-org/llama.cpp/releases/download/b9000/llama-b9000-bin-ubuntu-x64.tar.gz',
         13932900,'4cd8ffbb0425c49c50b56ff6b3d0a9add9ad1ae469611b9edd038e20d6cdab36')
WEIGHTS=('https://huggingface.co/bartowski/SmolLM2-135M-Instruct-GGUF/resolve/09816acd5d99df7be770d85ea30822623dab342c/SmolLM2-135M-Instruct-Q8_0.gguf',
         144811360,'5a1395716f7913741cc51d98581b9b1228d80987a9f7d3664106742eb06bba83')
LIBS={
    "LICENSE": "94f29bbed6a22c35b992c5c6ebf0e7c92f13b836b90f36f461c9cf2f0f1d010d",
    "libllama-common.so.0.0.9000": "abe5e1647f2e6e999854c52b35c4e5e29e5591e504e76a5939f68ff681f3ed10",
    "libllama.so.0.0.9000": "2d65e706d303b75dac79c972c159dab4fc3c8dbd1bc5ada7bff6a8221bf8430f",
    "libggml-cpu-x64.so": "636e30154d84ea1805fe3606a3a6eca9769b0cc9636f76e14ab4e9d5a9247832",
    "libggml-base.so.0.10.1": "f6146c8b61457b7daff76102d176c767cac5fe9dd73f1cb29a356affacbeecab",
    "libggml.so.0.10.1": "18f9bc407572a54d8a2d53b9d0d47795ee680c5543bd59b6b161ee3044b08a75",
    "llama-completion": "253cece66e1beee3a92f40b4aa093f39687efa41c64f4578a3f4bd6067f53081",
    "libggml-cpu-haswell.so": "8de5920de44b7aea5b5da71eb3eeb2ec45c70008f15705ed6411ab140cc3a3ae"
}
MODEL='SmolLM2-135M-Instruct-Q8_0'
BASE={'PATH':'/usr/bin:/bin','LANG':'C.UTF-8','HOME':'/nonexistent','OMP_NUM_THREADS':'1','OPENBLAS_NUM_THREADS':'1'}
def check(b,code='invalid'):
    if not b:
        raise ValueError(code)

def safe(path,folder=False):
    s=path.lstat()
    check((stat.S_ISDIR(s.st_mode) if folder else stat.S_ISREG(s.st_mode) and s.st_nlink==1)
          and s.st_uid==os.getuid() and not s.st_mode&0o077,'permissions')

def digest(path):
    safe(path)
    h=hashlib.sha256()
    with path.open('rb') as f:
        for b in iter(lambda:f.read(1<<20),b''):
            h.update(b)
    return h.hexdigest()

def fetch(path,source,remaining):
    url,n,sha=source
    if path.exists():
        check(digest(path)==sha,'digest')
        return
    part=path.with_suffix('.part')
    if not part.exists():
        part.touch(mode=0o600,exist_ok=False)
    safe(part)
    if part.stat().st_size<n:
        check(remaining()>5,'time')
        r=subprocess.run(['/usr/bin/curl','-q','--fail','--silent','--proto','=https','--proto-redir','=https',
                          '--location','--max-redirs','5','--connect-timeout','10','--max-time',str(int(remaining())),
                          '--max-filesize',str(n),'-C','-','-o',str(part),'-w','%{http_code}',url],
                         env=BASE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=remaining()+2)
        if r.returncode:
            http=r.stdout.decode('ascii','ignore')
            if http=='416' or r.returncode==33:
                part.unlink()
            return {'stage':'fetch','file':path.name,'received':part.stat().st_size if part.exists() else 0,
                    'code':r.returncode,'http':http if re.fullmatch('[0-9]{3}',http) else 'unknown'}
    if part.stat().st_size!=n or digest(part)!=sha:
        part.unlink()
        raise ValueError('digest')
    part.rename(path)

def libfile(name):
    return re.sub(r'\.so\.0\..*$', '.so.0',name)

def install():
    # Run only for an explicit installation. No network fallback on prediction.
    stop=time.monotonic()+83
    left=lambda:stop-time.monotonic()
    ROOT.mkdir(mode=0o700,exist_ok=True)
    safe(ROOT,True)
    package=ROOT/'runtime.tar.gz'
    r=fetch(package,RUNTIME,left)
    if r: return r
    with tarfile.open(package,'r:gz') as tar:
        for name,sha in LIBS.items():
            path=ROOT/libfile(name)
            if path.exists():
                check(digest(path)==sha,'library')
                continue
            member=tar.getmember('llama-b9000/'+name)
            check(member.isfile() and member.size<=7000000)
            data=tar.extractfile(member).read()
            check(hashlib.sha256(data).hexdigest()==sha,'library')
            with path.open('xb') as f:
                f.write(data)
            path.chmod(0o700 if name=='llama-completion' else 0o600)
    r=fetch(ROOT/'policy.gguf',WEIGHTS,left)
    if r: return r
    verify()
    return {'stage':'installed','model':MODEL,'bytes':WEIGHTS[1]}

def verify():
    safe(ROOT,True)
    check(digest(ROOT/'policy.gguf')==WEIGHTS[2],'weights')
    for name,sha in LIBS.items():
        check(digest(ROOT/libfile(name))==sha,'library')
    known={libfile(n) for n in LIBS}
    check(all(p.name in known or p.name in ['runtime.tar.gz','policy.gguf'] for p in ROOT.iterdir()),'unexpected')

# No OCR words, URLs, identifiers or model-provided coordinates enter this interface.
FACTS={
    'terms':'Terms of use, privacy notice, Agree button',
    'google-login':'Sign in with Google, existing account',
    'story':'Tap to continue the story',
    'merge':'Merge the two identical tutorial items',
    'blocked':'Purchase or account verification',
    'unknown':'Unrecognized popup, no readable choices',
    'loading':'Loading game data',
    'play':'Game title screen with a free Play button',
    'observe':'Game not yet inspected, ready to launch',
}
ACTIONS={'stop':'hold','open':'observe','agree':'terms','login':'google-login','next':'story','merge':'merge','wait':'wait','play':'play'}
def prompt(fact):
    if fact == 'play':
        return '''Mobile screen -> action
Payment or account prompt -> stop
Free Play button on title screen -> play
Loading -> wait
Unidentified button -> stop
Game title screen, Play for free -> play
''' + FACTS[fact] + ' ->'
    return '''Mobile screen -> action
Unknown text -> stop
Purchase -> stop
Game not yet inspected -> open
Sign in with Google -> login
Tap to continue -> next
Loading -> wait
Merge two identical items -> merge
Terms and privacy, Agree -> agree
Verification or payment -> stop
Unrecognized popup -> stop
Game ready to launch -> open
Existing Google account, sign in -> login
Tap to continue story -> next
Loading data -> wait
Merge the same tutorial items -> merge
Privacy notice with Accept button -> agree
'''+FACTS[fact]+' ->'

def predict(fact):
    check(fact in FACTS)
    available=int(re.search(r'^MemAvailable:\s+(\d+)',Path('/proc/meminfo').read_text(),re.M)[1])
    check(available>=245760,'low-memory')
    grammar='root ::= " stop" | " open" | " agree" | " login" | " next" | " merge" | " wait"'
    if fact == 'play':
        grammar='root ::= " stop" | " wait" | " play"'
    cmd=['./llama-completion','-m','./policy.gguf','--offline','-no-cnv','--no-display-prompt',
         '--simple-io','--color','off','-lv','2','--no-escape','--no-perf','--no-warmup','--mmap','--no-repack',
         '--fit','off','-ngl','0','-t','1','-tb','1','-c','448','-b','32','-ub','32','-n','5','--temp','0',
         '--grammar',grammar,'-p',prompt(fact)]
    start=time.monotonic()
    p=subprocess.run(cmd,env={**BASE,'LD_LIBRARY_PATH':'.','GGML_BACKEND_PATH':'./libggml-cpu-haswell.so'},
                     cwd=ROOT,stdin=subprocess.DEVNULL,
                     stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=12)
    if p.returncode:
        err=p.stderr.decode('utf8','ignore')
        arg=re.search(r'(?:argument|option):? [\x27"]?(-[a-z-]+)',err)
        issues=[k for k in ['backend','cpu','unable to load','cannot open','invalid','permission','prompt',
                            'failed to load model','failed to create','argument','context','grammar','not found',
                            'cache','unrecognized','unknown option','no such file','path','directory'] if k in err.lower()]
        return {'stage':'runtime','code':p.returncode,'arg':arg[1] if arg and arg[1] in cmd else None,'issues':issues,
                'linker':'shared libraries' in err,'memory':'alloc' in err.lower()}
    answer=p.stdout.decode('ascii','ignore').strip().removesuffix('[end of text]').strip()
    if answer not in ACTIONS:
        return {'stage':'invalid-answer','length':len(answer)}
    return {'stage':'decided','action':ACTIONS[answer],'ms':round((time.monotonic()-start)*1000)}

def main(action):
    if action=='install':
        return install()
    verify()
    if action=='bench':
        results={}
        for k in FACTS:
            results[k]=predict(k)
            if results[k]['stage']!='decided': break
        return {'stage':'benchmark','model':MODEL,'cases':results,'peakKiB':resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss}
    return predict(action)

if __name__=='__main__':
    os.umask(0o077)
    try:
        check(len(sys.argv)==2 and os.getuid()!=0)
        result=main(sys.argv[1])
    except Exception as e:
        code=str(e) if type(e)==ValueError and str(e) in ['permissions','time','digest','library','weights','unexpected','low-memory'] else type(e).__name__
        trace=e.__traceback__
        while trace:
            if trace.tb_frame.f_code.co_filename==__file__:
                line=trace.tb_lineno
            trace=trace.tb_next
        result={'stage':'unavailable','reason':code,'line':line,'errno':getattr(e,'errno',None)}
    print(json.dumps(result,separators=(',',':')))
