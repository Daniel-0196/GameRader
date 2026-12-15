"""Exercise a hidden prompt with synthetic input in an isolated pseudo terminal."""
import os
import pty
import select
import subprocess
import sys
import termios
import time
from pathlib import Path


def check(ok):
    if not ok:
        raise RuntimeError('terminal check failed')


def main():
    master, slave = pty.openpty()
    process = None
    dummy = b'sk-' + b'X' * 32
    try:
        os.set_blocking(slave,False)
        script=Path(__file__).resolve().parents[1]/'ops'/'hk-prompt.py'
        command=[sys.executable,'-I','-B',str(script)]
        if len(sys.argv)==2:
            node="""import {execFileSync} from 'node:child_process';
            if (!process.stdin.isTTY || !process.stderr.isTTY)process.exit(3);
            try {
              const value=execFileSync('/usr/bin/python3',['-I','-B',process.argv[1]],
                {stdio:['inherit','pipe','inherit'],maxBuffer:256,env:{PATH:'/usr/bin:/bin',LANG:'C.UTF-8'}});
              process.stdout.write(value);
            } catch {process.exit(4);}"""
            command=[sys.argv[1],'--input-type=module','-e',node,str(script)]
        process=subprocess.Popen(command,stdin=slave,stderr=slave,
                                 stdout=subprocess.PIPE,start_new_session=True)
        for entry, reason in [(b'',''),(b'sk-****','EMPTY'),(b'sk-sp-'+b'Y'*32,'MASKED'),
                              (b'invalid','PLAN_KEY'),(b'\x1b[200~  '+dummy+b' \x1b[201~','FORMAT')]:
            seen=b''
            deadline=time.monotonic()+4
            while b'Ctrl+C cancels): ' not in seen:
                check(time.monotonic()<deadline and process.poll() is None)
                if select.select([master],[],[],.1)[0]:
                    seen+=os.read(master,4096)
            check(not (termios.tcgetattr(slave)[3] & termios.ECHO))
            check(dummy not in seen and b'sk-' not in seen)
            check(not reason or ('HK_INPUT_'+reason).encode() in seen)
            os.write(master,entry+b'\r')
        out,_=process.communicate(timeout=3)
        check(process.returncode==0 and out==dummy)
        check(termios.tcgetattr(slave)[3] & termios.ECHO)
        if len(sys.argv)==1:
            check(not os.get_blocking(slave))
        if select.select([master],[],[],.05)[0]:
            check(dummy not in os.read(master,4096))
    finally:
        if process is not None and process.poll() is None:
            process.kill()
            process.wait()
        os.close(slave)
        os.close(master)


if __name__=='__main__':
    main()
