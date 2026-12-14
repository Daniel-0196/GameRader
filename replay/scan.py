"""Decode the local tutorial set once in presentation order, offline."""
from hashlib import sha256
import json
from pathlib import Path
import sys
from time import perf_counter_ns

from .dialog import recognizer

CLIPS = ("pilot", "kitchen", "guide1", "merge1", "guide2")


def clip(cv, path, board, recognize):
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 24 * 1024**2:
        raise ValueError("Expected a short local mp4")
    raw = path.read_bytes()
    if raw[4:8] != b"ftyp":
        raise ValueError("Invalid MP4 header")
    digest = sha256(raw).hexdigest()
    cap = cv.VideoCapture(str(path), cv.CAP_FFMPEG)
    frames = []
    try:
        count = int(cap.get(cv.CAP_PROP_FRAME_COUNT))
        fps = cap.get(cv.CAP_PROP_FPS)
        if not cap.isOpened() or not 1 <= count <= 2000 or not 1 <= fps <= 120:
            raise ValueError("Invalid recording metadata")
        for _ in range(count):
            ok, pixels = cap.read()
            ms = round(cap.get(cv.CAP_PROP_POS_MSEC))
            if not ok or ms < 0 or (frames and ms <= frames[-1]["ms"]):
                raise ValueError("Incomplete or non-monotonic recording")
            start = perf_counter_ns()
            observation = board.observe(pixels, recognize)
            us = round((perf_counter_ns() - start) / 1000)
            frames.append(dict(ms=ms, us=us, **observation))
        if cap.grab():
            raise ValueError("Frame count mismatch")
    finally:
        cap.release()
    duration = max(frames[-1]["ms"] + 1, round(1000 * count / fps))
    return dict(id=path.stem, sha256=digest, durationMs=duration, frames=frames)


def reference(cv, folder, name, at):
    # These two timestamps are training labels for the private calibration
    # movies only. They are never consulted when interpreting the input.
    png = folder / (name + "-clear.png")
    if png.exists():
        if png.is_symlink() or not png.is_file() or png.stat().st_size > 4 * 1024**2:
            raise ValueError("Invalid private reference")
        return cv.imread(str(png))
    path = folder / (name + ".mp4")
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 24 * 1024**2:
        raise ValueError("Missing calibration clip")
    cap = cv.VideoCapture(str(path), cv.CAP_FFMPEG)
    try:
        for _ in range(2000):
            ok, pixels = cap.read()
            if not ok:
                break
            if cap.get(cv.CAP_PROP_POS_MSEC) >= at:
                return pixels
        raise ValueError("Missing calibration frame")
    finally:
        cap.release()


def main(folder, names):
    # Delay the cv2 import so the spawned Maa worker never loads two native ABIs.
    from .vision import Tutorial, cv
    cv.setNumThreads(1)
    if not names or any(n not in (*CLIPS, "sample") for n in names):
        raise ValueError("Unknown recording")
    board = Tutorial(reference(cv, folder, "guide1", 5200),
                     reference(cv, folder, "merge1", 7800))
    with recognizer(board.prompts) as recognize:
        for level, example in enumerate(board.prompts, start=1):
            if not recognize((level, example)):
                raise ValueError("Maa prompt self-check failed")
        print(json.dumps([clip(cv, folder / f"{name}.mp4", board, recognize)
                          for name in names], separators=(",", ":")))


if __name__ == "__main__":
    main(Path(sys.argv[1]).resolve(strict=True), sys.argv[2:] or CLIPS)
