import io
import struct
import sys
import unittest
from pathlib import Path
import cv2 as cv
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'ops'))
import board_survey as board


def patterned():
    frames = []
    for i in range(board.COUNT):
        image = np.full((1280, 720, 3), 54, np.uint8)
        for y in range(310, 1040, 90):
            for x in range(45, 680, 90):
                cv.rectangle(image, (x, y), (x+87, y+87), (127, 92, 52), -1)
        for x in (180, 360):
            cv.circle(image, (x, 534), 32, (90, 155, 254), -1)
            cv.line(image, (x, 519), (x+11, 545), (14, 35, 78), 8)
        cv.circle(image, (300+i*14, 671), 18, (250, 250, 250), -1)
        frames.append(image)
    return frames


class SurveyTest(unittest.TestCase):
    def test_regions_and_repeats(self):
        d = board.survey(patterned())
        self.assertGreaterEqual(len(d['horizontal']), 6)
        self.assertGreaterEqual(len(d['vertical']), 6)
        self.assertEqual(len(d['path']), 6)
        self.assertTrue(d['matches'])
        self.assertTrue(any(abs(u-x-180) <= 2 and abs(v-y) <= 2 and score>=97
                            for x, y, u, v, score, *_ in d['matches']))
        self.assertTrue(d['motion'])
        self.assertGreater(d['animated'], 0)
        self.assertEqual(d['rims'], [])
        self.assertNotIn('action', d)

    def test_blank_and_private_regions_ignored(self):
        images = [np.zeros((1280, 720, 3), np.uint8) for _ in range(6)]
        for i, im in enumerate(images):
            im[:200] = 22*i
            im[1070:] = 42*i
        d = board.survey(images)
        self.assertFalse(d['motion'] or d['vertical'] or d['matches'] or d['white'])
        self.assertEqual(d['animated'], 0)

    def test_bad_input_and_fresh_guard(self):
        frames = patterned()
        wire = bytearray()
        for im in frames:
            p = cv.imencode('.png', im)[1].tobytes()
            wire += struct.pack('>I', len(p))+p
        calls = []
        def check(frame, mode):
            calls.append(mode)
            return dict(flags=['verify'] if len(calls) == 4 else [], spend=False,
                        labels=[], words=8, mergeCue='none')
        self.assertEqual(board.guarded(io.BytesIO(wire), check), {'stage':'guard'})
        self.assertEqual(calls, [11, 6, 11, 6])
        self.assertEqual(board.guarded(io.BytesIO(wire), check)['stage'], 'measured')
        for msg in [wire[:-5], wire+b'x', b'\xff'*200]:
            with self.assertRaises(ValueError):
                board.guarded(io.BytesIO(msg), check)


if __name__ == '__main__':
    unittest.main()
