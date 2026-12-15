import json
from pathlib import Path
import subprocess
import sys
import unittest

import cv2
import numpy as np

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'ops'))
import confirm_shape as cs


def canvas():
    return np.full((1280, 720, 3), 250, np.uint8)


def png(frame):
    return cv2.imencode('.png', frame)[1].tobytes()


def paint(frame, x, y, w, h, bgr, radius=16):
    mask = np.zeros((h, w), np.uint8)
    for a in (radius, w - radius - 1):
        for b in (radius, h - radius - 1):
            cv2.circle(mask, (a, b), radius, 255, -1)
    mask[radius:h-radius, :] = 255
    mask[:, radius:w-radius] = 255
    frame[y:y+h, x:x+w][mask != 0] = bgr


def boxes(frame):
    return cs.detect(png(frame))['buttons']


class TestShapes(unittest.TestCase):
    def test_palette(self):
        frame = canvas()
        expected = []
        for i, (name, hue) in enumerate([('green', 64), ('blue', 112), ('orange', 15),
                                         ('yellow', 28), ('red', 177), ('purple', 143),
                                         ('teal', 86), ('grey', None)]):
            color = (155, 155, 155) if hue is None else cv2.cvtColor(
                np.uint8([[[hue, 200, 205]]]), cv2.COLOR_HSV2BGR)[0, 0]
            y = 15 + i*165
            paint(frame, 90, y, 540, 88, color, 32)
            cv2.putText(frame, 'Agree', (293, y+54), cv2.FONT_HERSHEY_SIMPLEX, 1.3, (255, 255, 255), 3)
            expected.append([90, y, 540, 88, name])
        self.assertEqual(boxes(frame), expected)

    def test_panel_and_two_buttons(self):
        frame = canvas()
        frame[:] = (110, 65, 70)
        paint(frame, 20, 310, 680, 760, (255, 255, 255), 40)
        paint(frame, 40, 905, 286, 96, (155, 155, 155), 26)
        paint(frame, 370, 905, 290, 96, (238, 112, 22), 26)
        self.assertEqual(boxes(frame), [[40, 905, 286, 96, 'grey'], [370, 905, 290, 96, 'blue']])

    def test_glossy_shadow_single(self):
        frame = canvas()
        paint(frame, 160, 1029, 400, 110, (35, 100, 25), 34)
        paint(frame, 160, 1020, 400, 110, (66, 222, 50), 34)
        cv2.line(frame, (208, 1036), (518, 1036), (245, 255, 242), 3)
        cv2.putText(frame, 'ACCEPT', (245, 1093), cv2.FONT_HERSHEY_SIMPLEX, 1.8, (255, 255, 255), 5)
        self.assertEqual(boxes(frame), [[160, 1020, 400, 119, 'green']])

    def test_reject_gradient_without_contrast(self):
        frame = canvas()
        frame[:] = (170, 160, 150)
        paint(frame, 200, 400, 300, 100, (184, 178, 132))
        self.assertEqual(boxes(frame), [])

    def test_reject_backgrounds_outlines_and_bars(self):
        frame = canvas()
        bgr = (213, 110, 35)
        cv2.fillPoly(frame, [np.int32([[55, 124], [155, 60], [295, 120], [460, 50],
                                       [545, 170], [105, 182]])], bgr)
        cv2.rectangle(frame, (140, 320), (450, 440), bgr, 6)
        cv2.circle(frame, (310, 545), 80, bgr, -1)
        paint(frame, 120, 734, 390, 22, bgr, 5)
        paint(frame, 0, 820, 720, 115, bgr)
        paint(frame, 80, 970, 530, 235, bgr)
        self.assertEqual(boxes(frame), [])

    def test_limit_and_duplicates(self):
        frame = canvas()
        for i in range(16):
            paint(frame, 40 + 350 * (i % 2), 22 + (i // 2) * 144, 260, 74, (43, 216, 230))
        got = boxes(frame)
        self.assertEqual(len(got), 12)
        self.assertFalse(any(cs.overlap(a, b) for i, a in enumerate(got) for b in got[i+1:]))

    def test_dimensions_transparency_and_framing(self):
        frame = canvas()
        paint(frame, 200, 410, 300, 100, (215, 55, 20))
        rgba = cv2.cvtColor(frame, cv2.COLOR_BGR2BGRA)
        self.assertEqual(boxes(frame), boxes(rgba))
        rgba[0, 0, 3] = 0
        data = png(frame)
        for bad in (png(rgba), png(frame.transpose(1, 0, 2)), b'junk', data[:-4],
                    data + b'extra', data[:22] + b'x' + data[23:], data + b' ' * cs.MAX_BYTES):
            self.assertEqual(cs.detect(bad), {'buttons': []})

    def test_cli(self):
        frame = canvas()
        paint(frame, 154, 1130, 400, 110, (230, 115, 32))
        script = Path(cs.__file__)
        res = subprocess.run([sys.executable, '-B', str(script)], input=png(frame), capture_output=True, check=True)
        self.assertEqual(res.stderr, b'')
        self.assertEqual(json.loads(res.stdout), {'buttons': [[154, 1130, 400, 110, 'blue']]})


if __name__ == '__main__':
    unittest.main()
