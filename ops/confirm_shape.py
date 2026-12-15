#!/usr/bin/env python3
"""Single-frame visual candidates only. No OCR, UI input or network access."""
import json
import struct
import sys
import zlib

import cv2
import numpy as np

W, H, MAX_BYTES = 720, 1280, 6 << 20
PNG = b'\x89PNG\r\n\x1a\n'
# OpenCV hue ranges, with wraparound for red. Extend by 6 for shaded rims.
HUES = (('red', -9, 7), ('orange', 8, 21), ('yellow', 22, 37),
        ('green', 38, 81), ('teal', 82, 95), ('blue', 96, 128), ('purple', 129, 170))


def decode(data):
    if not data.startswith(PNG) or len(data) > MAX_BYTES:
        return None
    # Check dimensions before decoding. Discard metadata (and any plain text).
    raw, pos = bytearray(PNG), 8
    while pos + 12 <= len(data):
        size, tag = struct.unpack_from('>I4s', data, pos)
        end = pos + size + 12
        if end > len(data) or zlib.crc32(data[pos+4:end-4]) != struct.unpack_from('>I', data, end-4)[0]:
            return None
        if pos == 8:
            if tag != b'IHDR' or data[pos+8:end-4] not in (
                    struct.pack('>IIBBBBB', W, H, 8, mode, 0, 0, 0) for mode in (2, 6)):
                return None
        elif tag not in (b'IDAT', b'IEND') and not tag[0] & 32:
            return None
        if tag in (b'IHDR', b'IDAT', b'IEND'):
            raw.extend(data[pos:end])
        if tag == b'IEND':
            if size or end != len(data):
                return None
            frame = cv2.imdecode(np.frombuffer(raw, np.uint8), cv2.IMREAD_UNCHANGED)
            if frame is None or (frame.shape[2] == 4 and frame[:, :, 3].min() != 255):
                return None
            return frame[:, :, :3]
        pos = end
    return None


def four_edges(frame, mask, x, y, w, h):
    # Compare the inside and outside along the middle of all four sides.
    # Avoid rounded corners, require a continuous filled rim and visible contrast.
    for img, fill, l, t, a, b in ((frame, mask, x, y, w, h),
                                   (frame.swapaxes(0, 1), mask.T, y, x, h, w)):
        span = slice(l + a // 3, l + a - a // 3)
        for outside, inside in ((t - 5, t + 6), (t + b + 4, t + b - 7)):
            if np.count_nonzero(fill[inside, span]) < 0.68 * len(fill[inside, span]):
                return False
            delta = cv2.absdiff(img[inside, span], img[outside, span])
            if (delta.max(axis=1) >= 36).mean() < 0.72:
                return False
    return True


def overlap(a, b):
    x, y, w, h = a[:4]
    u, v, p, q = b[:4]
    area = max(0, min(x+w, u+p) - max(x, u)) * max(0, min(y+h, v+q) - max(y, v))
    return area > .65 * min(w*h, p*q)


def candidates(frame):
    hsv = cv2.cvtColor(frame, cv2.COLOR_BGR2HSV)
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 5))
    found = []
    for color, lo, hi in HUES + (('grey', 0, 0),):
        if color == 'grey':
            mask = cv2.inRange(hsv, (0, 0, 85), (179, 32, 215))
        else:
            mask = cv2.inRange(hsv, (max(0, lo-6), 65, 96), (hi+6, 255, 255))
            if color == 'red':
                mask |= cv2.inRange(hsv, (165, 65, 96), (179, 255, 255))
        closed = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, kernel)
        contours = cv2.findContours(closed, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)[-2]
        for contour in contours:
            x, y, w, h = cv2.boundingRect(contour)
            if not (6 <= x and x+w <= W-6 and 6 <= y and y+h <= H-6 and
                    w >= 100 and 40 <= h <= 184 and 1.65 <= w/h <= 13):
                continue
            area = cv2.contourArea(contour)
            if (area < .78*w*h or area < .95*cv2.contourArea(cv2.convexHull(contour))
                    or cv2.arcLength(contour, True) > 2.25*(w+h)):
                continue
            region = mask[y:y+h, x:x+w]
            density = cv2.countNonZero(region) / (w*h)
            if density < .59 or not four_edges(frame, mask, x, y, w, h):
                continue
            if color != 'grey':
                values = hsv[y:y+h, x:x+w, 0][region != 0].astype(np.int16)
                if color == 'red':
                    values[values > 90] -= 180
                if not lo <= int(np.median(values)) <= hi:
                    continue
            found.append((area * density, [x, y, w, h, color]))
    result = []
    for _, box in sorted(found, reverse=True):
        if not any(overlap(box, prior) for prior in result):
            result.append(box)
            if len(result) == 12:
                break
    return sorted(result, key=lambda box: (box[1], box[0]))


def detect(data):
    try:
        frame = decode(data)
        return {'buttons': [] if frame is None else candidates(frame)}
    except (ValueError, IndexError, cv2.error, struct.error):
        return {'buttons': []}


if __name__ == '__main__':
    cv2.setNumThreads(1)
    print(json.dumps(detect(sys.stdin.buffer.read(MAX_BYTES + 1)), separators=(',', ':')))
