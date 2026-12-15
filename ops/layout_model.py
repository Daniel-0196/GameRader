"""Optional offline visual cross-check. No network during inference, no touch targets."""
import contextlib
import ctypes
import json
import os
from pathlib import Path
import re
import resource
import subprocess
import sys
import time

sys.path.insert(0,str(Path(__file__).resolve().parent))
import edge_model as cpu

ROOT=Path('observer/layout-v1')
MODEL='SmolVLM-256M-Instruct-Q8_0'
PREFIX='https://huggingface.co/ggml-org/SmolVLM-256M-Instruct-GGUF/resolve/b9e4379657e1450d04d02eec8e345667265b0a00/'
FILES={
    'text.gguf':(PREFIX+MODEL+'.gguf',175054528,'2a31195d3769c0b0fd0a4906201666108834848db768af11de1d2cef7cd35e65'),
    'image.gguf':(PREFIX+'mmproj-'+MODEL+'.gguf',103769856,'7e943f7c53f0382a6fc41b6ee0c2def63ba4fded9ab8ed039cc9e2ab905e0edd')
}
BINARY='llama-mtmd-cli'
LIBS={k:v for k,v in cpu.LIBS.items() if k!='llama-completion'}
LIBS.update({
    BINARY:'a1276f61d500679fc05106bdf0adc7d947968685f2d5dcb84de191bb0ab46c12',
    'libmtmd.so.0.0.9000':'73515bba49ca1bf775f7cb292661d2ea9d4073a8bd7845b06b66fd5ad96695c5'
})
ENV={**cpu.BASE,'MALLOC_ARENA_MAX':'1','LD_LIBRARY_PATH':'.','GGML_BACKEND_PATH':'./libggml-cpu-haswell.so'}
MIB=1024*1024
check=cpu.check

def verify():
    cpu.safe(ROOT,True)
    expected={cpu.libfile(k):v for k,v in LIBS.items()}
    expected.update({name:entry[2] for name,entry in FILES.items()})
    check(set(p.name for p in ROOT.iterdir())==set(expected),'unexpected')
    for name,sha in expected.items():
        check(cpu.digest(ROOT/name)==sha,'digest')

def install():
    # Explicit bootstrap only. Reuse the already approved b9000 archive.
    deadline=time.monotonic()+76
    cpu.safe(cpu.ROOT,True)
    archive=cpu.ROOT/'runtime.tar.gz'
    check(cpu.digest(archive)==cpu.RUNTIME[2],'digest')
    ROOT.mkdir(mode=0o700,exist_ok=True)
    cpu.safe(ROOT,True)
    with cpu.tarfile.open(archive,'r:gz') as bundle:
        for name,sha in LIBS.items():
            path=ROOT/cpu.libfile(name)
            if path.exists():
                check(cpu.digest(path)==sha,'digest')
                continue
            member=bundle.getmember('llama-b9000/'+name)
            check(member.isfile() and member.size<=7000000)
            data=bundle.extractfile(member).read()
            check(cpu.hashlib.sha256(data).hexdigest()==sha,'digest')
            with path.open('xb') as f:
                f.write(data)
            path.chmod(0o700 if name==BINARY else 0o600)
    for name,entry in FILES.items():
        pending=cpu.fetch(ROOT/name,entry,lambda:deadline-time.monotonic())
        if pending:
            return pending
    verify()
    return {'stage':'installed','model':MODEL,'bytes':sum(entry[1] for entry in FILES.values())}

def headroom():
    value=int(re.search(r'^MemAvailable:\s+(\d+)',Path('/proc/meminfo').read_text(),re.M)[1])
    return value//1024

def limits(parent):
    # Linux PR_SET_PDEATHSIG. Refuse to start after a parent timeout.
    check(ctypes.CDLL(None).prctl(1,9,0,0,0)==0 and os.getppid()==parent)
    resource.setrlimit(resource.RLIMIT_CORE,(0,0))
    # Read-only weight mappings count against virtual space before they
    # become resident. Keep the independent 400 MiB RSS guard and host floor.
    resource.setrlimit(resource.RLIMIT_AS,(864*MIB,864*MIB))
    # VmData also counts untouched decoder scratch pages. Keep sufficient
    # virtual data space for those pages. RSS is independently checked.
    resource.setrlimit(resource.RLIMIT_DATA,(448*MIB,448*MIB))
    resource.setrlimit(resource.RLIMIT_CPU,(18,19))

@contextlib.contextmanager
def image_fd(png):
    check(len(png)<=300000 and png.startswith(b'\x89PNG\r\n\x1a\n\0\0\0\rIHDR'))
    check(png[16:24]==b'\0\0\0\xd8\0\0\x01\x80')
    fd=os.memfd_create('layout',os.MFD_CLOEXEC)
    try:
        check(os.write(fd,png)==len(png))
        os.lseek(fd,0,os.SEEK_SET)
        yield fd
    finally:
        os.close(fd)

def arguments(fd):
    check(type(fd) is int and fd>=3)
    return ['./'+BINARY,'-m','./text.gguf','--mmproj','./image.gguf','--image','/proc/self/fd/'+str(fd),
            '--offline','--no-mmproj-offload','--no-warmup','--no-repack','--mmap','--fit','off',
            '-ngl','0','-t','1','-tb','1','-c','512','-b','32','-ub','16','-fa','on','--temp','0','-lv','2','-n','2',
            '--grammar','root ::= "Yes" | "No"',
            '-p','Is there a grid of many square game tiles in this picture? Answer Yes or No.']

def run_image(png):
    # Address space cap + reserve memory for the rest of the host. No core dumps.
    check(headroom()>=460,'low-memory')
    start=time.monotonic()
    peak=0
    usage={'virtualMiB':0,'dataMiB':0}
    parent=os.getpid()
    with image_fd(png) as fd:
        with subprocess.Popen(arguments(fd),cwd=ROOT,env=ENV,pass_fds=(fd,),preexec_fn=lambda:limits(parent),
                               stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE) as p:
            try:
                while True:
                    try:
                        out,err=p.communicate(timeout=.02)
                        break
                    except subprocess.TimeoutExpired:
                        try:
                            data=Path('/proc',str(p.pid),'status').read_text()
                            for field,key in [('VmPeak','virtualMiB'),('VmData','dataMiB')]:
                                match=re.search('^'+field+r':\s+(\d+)',data,re.M)
                                if match:
                                    usage[key]=max(usage[key],(int(match[1])+1023)//1024)
                            peak=max(peak,int(re.search(r'^VmHWM:\s+(\d+)',data,re.M)[1])//1024)
                        except (FileNotFoundError,TypeError,ProcessLookupError):
                            pass
                        check(peak<=400 and headroom()>=110,'low-memory')
                        check(time.monotonic()-start<21,'time')
            finally:
                if p.poll() is None:
                    p.kill()
                    p.communicate()
    # Linux ru_maxrss includes the decoder child and short spikes between polls.
    peak=max(peak,(resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss+1023)//1024)
    stats={'ms':round(1000*(time.monotonic()-start)),'peakMiB':peak,**usage}
    if peak>400:
        return {'stage':'unavailable','reason':'low-memory',**stats}
    text=out.strip()
    if not p.returncode and text in (b'Yes',b'No'):
        return {'stage':'classified','grid':text==b'Yes',**stats}
    # Only fixed categories can leave this subprocess. Never return model text.
    detail=err.lower()
    codes=['alloc','bad_alloc','memory','unsupported','no such file','invalid argument','unknown option',
           'failed to load','unable to load','image','backend','libmtmd','template','context','tokenize']
    issues=[k for k in codes if k.encode() in detail]
    # Numeric diagnostics distinguish a failed graph allocation, a bad
    # decoding argument, and unexpected output. Never log model responses.
    allocation=re.search(rb'(?:allocat\w*|malloc)\D{0,36}([0-9]{4,10}) bytes',detail)
    if allocation:
        stats['allocationMiB']=min(4096,(int(allocation[1])+MIB-1)//MIB)
    stats['outBytes']=min(len(out),8192)
    stats['exit']=max(-128,min(255,p.returncode))
    return {'stage':'runtime','code':p.returncode,'issues':issues,**stats}

def main(action):
    if action=='install':
        return install()
    check(action in ('board','story'))
    verify()
    fixture=Path(__file__).with_name('layout_fixture.py')
    p=subprocess.run([sys.executable,'-I','-B',str(fixture),action],env=cpu.BASE,
                     timeout=4,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL)
    check(p.returncode==0,'fixture')
    return run_image(p.stdout)

if __name__=='__main__':
    os.umask(0o077)
    try:
        check(len(sys.argv)==2 and os.getuid()!=0)
        result=main(sys.argv[1])
    except Exception as error:
        code=str(error) if type(error)==ValueError and str(error) in [
            'permissions','time','digest','unexpected','low-memory','fixture'] else type(error).__name__
        result={'stage':'unavailable','reason':code}
    print(json.dumps(result,separators=(',',':')))
