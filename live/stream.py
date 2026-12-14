"""Read one bounded AVC elementary stream on stdin. No files or device access for input."""
import json
from multiprocessing import get_context
import os
from pathlib import Path
import sys
import time


def adjacent(pipe, raw):
    from replay.tutorial import Adjacent, decode, cv
    import numpy as np
    cv.setNumThreads(1)
    board = Adjacent(decode(raw))
    del raw
    pipe.send("ready")
    while frame := pipe.recv_bytes(720 * 1280 * 3):
        start = time.monotonic_ns()
        result = board.observe(np.frombuffer(frame,dtype=np.uint8).reshape(1280,720,3))
        pipe.send(dict(us=(time.monotonic_ns()-start)//1000, **result))


def vision(pipe, folder):
    # Keep PyAV, cv2 and Maa's bundled OpenCV in separate processes.
    import numpy as np
    from replay.dialog import recognizer
    from replay.scan import reference
    from replay.vision import Tutorial, cv

    cv.setNumThreads(1)
    board = Tutorial(reference(cv, folder, "guide1", 5200),
                     reference(cv, folder, "merge1", 7800))
    with recognizer(board.prompts) as recognize:
        for level, prompt in enumerate(board.prompts, 1):
            if not recognize((level, prompt)):
                raise RuntimeError("Calibration failed")
        pipe.send("ready")
        while True:
            raw = pipe.recv_bytes(720 * 1280 * 3)
            if not raw:
                return
            pixels = np.frombuffer(raw, dtype=np.uint8).reshape(1280, 720, 3)
            start = time.monotonic_ns()
            result = board.observe(pixels, recognize)
            pipe.send(dict(us=(time.monotonic_ns()-start)//1000, **result))
            del pixels, raw


def output(**data):
    print(json.dumps(data, separators=(",", ":")), flush=True)


def read_avc(pipe):
    import av

    codec = av.CodecContext.create("h264", "r")
    codec.thread_count = 1
    size = 0
    output(ready=True)
    while chunk := os.read(0, 65536):
        # Annex B has no reliable device PTS. Stamp arrival, not recognition.
        ms = time.monotonic_ns() // 1_000_000
        size += len(chunk)
        if size > 12 * 1024**2:
            raise ValueError("Stream limit")
        decoded = [frame for packet in codec.parse(chunk) for frame in codec.decode(packet)]
        if not decoded:
            continue
        frame = decoded[-1]
        if frame.width != 720 or frame.height != 1280 or frame.is_corrupt:
            raise ValueError("Unexpected video")
        pipe.send_bytes(frame.to_ndarray(format="bgr24").tobytes())
        if not pipe.poll(2):
            raise TimeoutError("Worker stalled")
        # Never spread a batch across invented timestamps to get a stable match.
        output(ms=ms, batch=len(decoded), **pipe.recv())
    # Do not use trailing buffered frames as fresh observations.


def main(folder):
    ctx = get_context("spawn")
    pipe, reader = ctx.Pipe()
    if folder is None:
        with os.fdopen(3, 'rb') as ref:
            raw = ref.read(10*1024**2+1)
        if not 0 < len(raw) <= 10*1024**2:
            raise ValueError("Invalid reference")
        proc = ctx.Process(target=adjacent,args=(reader,raw))
    else:
        proc = ctx.Process(target=vision, args=(reader, folder))
    proc.start()
    reader.close()
    try:
        if not pipe.poll(12) or pipe.recv() != "ready":
            raise RuntimeError("Vision unavailable")
        read_avc(pipe)
        pipe.send_bytes(b"")
    finally:
        pipe.close()
        proc.join(3)
        if proc.is_alive():
            proc.terminate()
            proc.join()
    if proc.exitcode != 0:
        raise RuntimeError("Reader stopped")


if __name__ == "__main__":
    main(None if sys.argv[1]=='--adjacent' else Path(sys.argv[1]))
