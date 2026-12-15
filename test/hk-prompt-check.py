"""Exercise a hidden prompt with synthetic input in an isolated pseudo terminal."""
import os
import pty
import runpy
import select
import subprocess
import sys
import termios
import time
from pathlib import Path


def check(ok):
    if not ok:
        raise RuntimeError('terminal check failed')


def check_normalization(script):
    module = runpy.run_path(str(script))
    normalize = module['normalize']
    start, end = '\x1b[200~', '\x1b[201~'
    dummy = 'sk-' + 'aZ7_-.~+/' * 4
    minimum, maximum = 'sk-' + 'A' * 24, 'sk-' + 'B' * 128
    for index, (raw, expected) in enumerate([
        (minimum, minimum), (minimum + '==', minimum + '=='), (maximum, maximum),
        *((dummy + pad, dummy + pad) for pad in ('', '=', '==')),
        (maximum[:-2] + '==', maximum[:-2] + '=='),
        ('sk-' + '_' * 23 + '8', 'sk-' + '_' * 23 + '8'),
        ('\ufeff \u200b' + dummy + '\u00a0\u200b ', dummy),
        (start + '  ' + dummy + ' ' + end, dummy),
        (start * 2 + '\ufeff“' + dummy + '”\u200b' + end * 2, dummy),
        ("'" + dummy + "'", dummy), ('"' + dummy + '"', dummy),
        ('‘' + dummy + '’', dummy), ('“' + dummy + '”', dummy),
    ]):
        if normalize(raw) != ('OK', expected):
            raise RuntimeError('normalization acceptance case %d failed' % index)

    diagnostics = [
        (' \ufeff\u200b ', 'EMPTY'), ('invalid', 'PREFIX'),
        (start + 'sk-****' + end, 'MASKED'), ('“sk-…123”', 'MASKED'),
        ("'sk-sp-" + 'Y' * 32 + "'", 'PLAN_KEY'),
        (minimum[:-1], 'SIZE'), (minimum[:-1] + '==', 'SIZE'), (maximum + 'B', 'SIZE'),
        (maximum[:-1] + '==', 'SIZE'), (dummy + '...', 'MASKED'),
        (dummy[:10] + ' ' + dummy[10:], 'SPACE'),
        (dummy[:10] + '\t' + dummy[10:], 'SPACE'),
        (dummy[:10] + '汉' + dummy[10:], 'UNICODE'),
        (dummy[:10] + '\u200b' + dummy[10:], 'UNICODE'),
        (dummy[:10] + '=' + dummy[10:], 'CHARS'),
        (dummy + '===', 'CHARS'), ('sk-' + '-._~+/' * 4, 'CHARS'),
        (dummy[:10] + '!' + dummy[10:], 'CHARS'),
        ('node ops/hk-advisor.mjs setup', 'SETUP_COMMAND'),
        (start + dummy, 'PASTE'), (dummy + end, 'PASTE'),
        ('[200~' + dummy, 'PASTE'), ('^[[200~' + dummy, 'PASTE'),
        ('export DASHSCOPE_API_KEY=' + dummy, 'WRAPPER'),
        (dummy + dummy, 'MULTIPLE'), (dummy + ' ' + dummy, 'MULTIPLE'),
        (dummy + '\n' + dummy, 'MULTILINE'), (dummy + '\r' + dummy, 'MULTILINE'),
    ]
    check({code for _, code in diagnostics} == set(module['HINTS']))
    for index, (raw, code) in enumerate(diagnostics):
        if normalize(raw) != (code, None):
            raise RuntimeError('normalization diagnostic case %d failed' % index)

    # Invalid paste framing or extra data must never be silently stripped.
    for index, raw in enumerate([
        start * 3 + dummy + end * 3,
        '“' + dummy + '’', "'" + dummy, '"' + dummy + '" trailing',
        '""' + dummy + '""',
        '\x1b[31m' + dummy, dummy + '\x00', dummy + ';',
        dummy + '\r\nX-Extra: value', dummy + '\n', dummy + '\r',
        *(dummy[:10] + c + dummy[10:] for c in (' ', '\n', '\r', '\t', '\ufeff', '\u200b')),
    ]):
        status, value = normalize(raw)
        if status == 'OK' or value is not None:
            raise RuntimeError('normalization rejection case %d failed' % index)


def main():
    script = Path(__file__).resolve().parents[1] / 'ops' / 'hk-prompt.py'
    check_normalization(script)
    master, slave = pty.openpty()
    process = None
    dummy = b'sk-' + b'aZ7_-.~+/' * 4 + b'=='
    try:
        os.set_blocking(slave,False)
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
                              (b'invalid','PLAN_KEY'),(b'sk-short','PREFIX'),
                              (dummy[:10]+b' '+dummy[10:],'SIZE'),
                              (dummy[:10]+'汉'.encode('utf-8')+dummy[10:],'SPACE'),
                              (dummy+b'!','UNICODE'),(b'node ops/hk-advisor.mjs setup','CHARS'),
                              (('\x1b[200~' * 2 + '\ufeff“' + dummy.decode('ascii') +
                                '”\u200b' + '\x1b[201~' * 2).encode('utf-8'),'SETUP_COMMAND')]:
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
