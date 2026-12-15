"""Terminal-only input. The sole success output goes to the parent process."""
import getpass
import os
import re
import stat
import sys
import warnings

PROMPT = 'GameRader HK Qwen3-VL-Plus API Key (hidden, Ctrl+C cancels): '
START, END = '\x1b[200~', '\x1b[201~'


def normalize(raw):
    value = raw.strip()
    if value.startswith(START) and value.endswith(END):
        value = value[len(START):-len(END)].strip()
    if not value:
        return 'EMPTY', None
    if any(c in value for c in ('*', '•', '●', '…', '...')):
        return 'MASKED', None
    if value.startswith('sk-sp-'):
        return 'PLAN_KEY', None
    if not re.fullmatch(r'sk-[A-Za-z0-9_-]{24,128}', value):
        return 'FORMAT', None
    return 'OK', value


def main():
    kind = os.fstat(1).st_mode
    if not (os.isatty(0) and os.isatty(2) and (stat.S_ISSOCK(kind) or stat.S_ISFIFO(kind))):
        return 3
    # An inherited Node TTY can be nonblocking. Do not treat EAGAIN as a
    # password, or fall back to echoed input when no controlling tty exists.
    previous = os.get_blocking(0)
    try:
        os.set_blocking(0, True)
        warnings.simplefilter('error', getpass.GetPassWarning)
        while True:
            code, key = normalize(getpass.getpass(PROMPT))
            if key is not None:
                sys.stdout.write(key)
                sys.stdout.flush()
                return 0
            print('HK_INPUT_' + code + ' - enter the full pay-as-you-go key, or Ctrl+C to cancel.',
                  file=sys.stderr, flush=True)
    except (KeyboardInterrupt, EOFError):
        return 2
    except Exception:
        return 3
    finally:
        os.set_blocking(0, previous)


if __name__ == '__main__':
    sys.exit(main())
