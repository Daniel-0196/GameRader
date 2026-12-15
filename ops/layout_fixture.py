"""Pipe one fixed offline validation sample to the local layout classifier."""
from contextlib import contextmanager
import hashlib
import math
import os
import stat
import sys


# Digests and counts: ops/agent-replay.mjs. Use presentation time, not fps.
# replay/scan.py selects guide1 at 5200 ms. ops/clip.mjs records pilot after
# the two kitchen-intro checks, without the later input. See replay/check.mjs.
CLIPS = {
    'board': ('guide1.mp4', 'c46f3c6b2ba837355a3bd7587b18318c0fae1cf7fb34fb23130458d430345e35',
              121, 5200, 5750),
    'story': ('pilot.mp4', '4958a405e1f1632138f3c3dd9b0b3d270cb9256090c8882f27b9c6ff5a534048',
              45, 500, 1000),
}


def require(value):
    if not value:
        raise ValueError()


def stamp(fd):
    s = os.fstat(fd)
    require(stat.S_ISREG(s.st_mode) and s.st_uid == os.geteuid() and s.st_nlink == 1
            and stat.S_IMODE(s.st_mode) in (0o400, 0o600) and 8 <= s.st_size <= 12 * 1024**2)
    return s.st_dev, s.st_ino, s.st_mtime_ns, s.st_ctime_ns, s.st_size


@contextmanager
def verified(name, digest):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC
    folder = os.open('recording', flags | os.O_DIRECTORY)
    try:
        s = os.fstat(folder)
        require(stat.S_ISDIR(s.st_mode) and s.st_uid == os.geteuid()
                and stat.S_IMODE(s.st_mode) in (0o500, 0o700))
        fd = os.open(name, flags | os.O_NONBLOCK, dir_fd=folder)
        try:
            before = stamp(fd)
            remaining = before[-1]
            value = hashlib.sha256()
            while remaining:
                part = os.read(fd, min(remaining, 65536))
                require(part)
                value.update(part)
                remaining -= len(part)
            require(value.hexdigest() == digest and stamp(fd) == before)
            os.lseek(fd, 0, os.SEEK_SET)
            # FFmpeg reopens the verified descriptor, never a path from argv.
            yield '/proc/self/fd/' + str(fd)
            require(stamp(fd) == before)
        finally:
            os.close(fd)
    finally:
        os.close(folder)


def decode(cv, source, count, start, end):
    cap = cv.VideoCapture(source, cv.CAP_FFMPEG)
    try:
        require(cap.isOpened() and cap.get(cv.CAP_PROP_FRAME_COUNT) == count)
        previous = -1
        for _ in range(count):
            ok, frame = cap.read()
            require(ok and frame is not None)
            try:
                ms = cap.get(cv.CAP_PROP_POS_MSEC)
                require(frame.shape == (1280, 720, 3) and frame.dtype.name == 'uint8'
                        and math.isfinite(ms) and 0 <= ms <= end and ms > previous)
                previous = ms
                if ms < start:
                    continue
                small = cv.resize(frame, (216, 384), interpolation=cv.INTER_AREA)
                try:
                    require(small.shape == (384, 216, 3))
                    ok, encoded = cv.imencode('.png', small)
                    require(ok and 0 < encoded.nbytes <= 512 * 1024)
                    return encoded
                finally:
                    small.fill(0)
            finally:
                frame.fill(0)
        raise ValueError()
    finally:
        cap.release()


def extract(args):
    require(len(args) == 1 and args[0] in CLIPS)
    name, digest, count, start, end = CLIPS[args[0]]
    with verified(name, digest) as source:
        import cv2 as cv
        cv.setNumThreads(1)
        return decode(cv, source, count, start, end)


def main(args):
    # Run as a standalone process only. Keep native diagnostics off the pipe.
    sys.dont_write_bytecode = True
    try:
        sink = os.open(os.devnull, os.O_WRONLY)
        os.dup2(sink, 2)
        os.close(sink)
        out = sys.stdout.fileno()
        require(stat.S_ISFIFO(os.fstat(out).st_mode))
        pipe = os.dup(out)
        try:
            os.dup2(2, out)
            result = extract(args)
            try:
                os.dup2(pipe, out)
                require(sys.stdout.buffer.write(result) == result.nbytes)
                sys.stdout.buffer.flush()
            finally:
                os.dup2(2, out)
                result.fill(0)
        finally:
            os.close(pipe)
        return 0
    except Exception:
        return 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
