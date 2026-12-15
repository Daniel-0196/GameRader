"""Terminal-only input. The sole success output goes to the parent process."""
import getpass
import os
import re
import stat
import sys
import warnings

PROMPT = 'GameRader HK Qwen3-VL-Plus API Key (hidden, Ctrl+C cancels): '
START, END = '\x1b[200~', '\x1b[201~'


# A browser or password manager may add invisible edge padding. Only strip
# complete outer wrappers. Never extract a token from an arbitrary command.
PADDING = ' \t\u00a0\u200b\ufeff\u3000'
QUOTES = {'"':'"', "'":"'", '“':'”', '‘':'’'}


def normalize(raw):
    if '\n' in raw or '\r' in raw:
        return 'MULTILINE', None
    value = raw.strip(PADDING)
    for _ in range(2):
        if value.startswith(START) and value.endswith(END):
            value = value[len(START):-len(END)].strip(PADDING)
    if len(value) >= 2 and QUOTES.get(value[0]) == value[-1]:
        value = value[1:-1].strip(PADDING)
    if not value:
        return 'EMPTY', None
    if 'ops/hk-advisor.mjs' in value:
        return 'SETUP_COMMAND', None
    if any(c in value for c in ('*', '•', '●', '…', '...')):
        return 'MASKED', None
    if '\x1b' in value or value.startswith(('[200~', '^[[200~')):
        return 'PASTE', None
    if value.startswith('sk-sp-'):
        return 'PLAN_KEY', None
    if not value.startswith('sk-'):
        return ('WRAPPER' if 'sk-' in value else 'PREFIX'), None
    if 'sk-' in value[3:]:
        return 'MULTIPLE', None
    # Match the caller's safe Bearer subset (RFC 6750 section 2.1).
    # Do not remove or transform any character inside the credential.
    tail = value[3:]
    if any(c.isspace() for c in tail):
        return 'SPACE', None
    if not tail.isascii():
        return 'UNICODE', None
    if not re.fullmatch(r'[a-zA-Z0-9._~+/-]*={0,2}', tail):
        return 'CHARS', None
    if len(tail.rstrip('=')) < 24 or len(tail) > 128:
        return 'SIZE', None
    if not any(c.isalnum() for c in tail):
        return 'CHARS', None
    return 'OK', value


HINTS = {
    'SETUP_COMMAND': 'Clipboard still contains setup instructions. Copy the key again.',
    'EMPTY': 'Nothing received. Use the terminal paste control.',
    'MASKED': 'A masked value cannot be used. Use the original saved key.',
    'PASTE': 'Incomplete terminal wrapper. Use the Workbench paste control.',
    'PLAN_KEY': 'Use a pay-as-you-go key, not a subscription key.',
    'PREFIX': 'Expected a regular Bailian API key. Check the copy source.',
    'WRAPPER': 'Copy only the value, without variable names or commands.',
    'MULTIPLE': 'More than one key marker. Paste only once.',
    'MULTILINE': 'Paste a single line.',
    'SPACE': 'Unexpected whitespace inside the value. Copy a single value.',
    'UNICODE': 'Unexpected non-ASCII text. Check the original copy source.',
    'CHARS': 'Unsupported characters. Do not edit the key by hand.',
    'SIZE': 'Unsupported key format. Check that the original key was copied in full.',
}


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
            print('HK_INPUT_' + code + ' - ' + HINTS[code],
                  file=sys.stderr, flush=True)
    except (KeyboardInterrupt, EOFError):
        return 2
    except Exception:
        return 3
    finally:
        os.set_blocking(0, previous)


if __name__ == '__main__':
    sys.exit(main())
