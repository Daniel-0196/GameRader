import unittest
from copy import deepcopy
import cv2 as cv
import numpy as np

import sys
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'ops'))
import merge_cue


def evidence():
    page = dict(flags=['play'], words=5, mergeCue='same', labels=[], exactGoogle=False,
                exactStory=False, spend=False)
    return dict(layouts=[page, deepcopy(page)], buttons=[], detail=[], box=None, kind='unknown')


def tile(board, x, y, marked=True, fruit=True):
    img = board[y-46:y+46, x-46:x+46]
    img[:] = (238, 233, 224)
    if marked:
        cv.rectangle(img, (2, 2), (89, 89), (6, 212, 254), 4)
    if fruit:
        cv.circle(img, (47, 50), 24, (28, 38, 196), -1)
        cv.circle(img, (38, 40), 6, (75, 97, 233), -1)
        cv.ellipse(img, (51, 25), (13, 6), -31, 0, 360, (32, 92, 27), -1)
        cv.line(img, (46, 32), (43, 16), (9, 51, 32), 3)


def screen(vertical=False, reverse=False, pointer=True, fruit=True):
    board = np.full((1280, 720, 3), 63, np.uint8)
    tile(board, 220, 640, fruit=fruit)
    tile(board, 220 if vertical else 396, 816 if vertical else 640, fruit=fruit)
    if pointer:
        pts = np.int32([[-34,-7],[4,-7],[4,-20],[34,0],[4,20],[4,7],[-34,7]])
        if reverse:
            pts[:, 0] *= -1
        pts = pts[:, ::-1]+[220,728] if vertical else pts+[308,640]
        cv.fillPoly(board, [np.int32(pts)], (255,255,255))
    return board


class TestMergeCue(unittest.TestCase):
    def test_direction(self):
        for vertical in (False, True):
            for reverse in (False, True):
                a, b = [220,640], [220,816] if vertical else [396,640]
                msg = evidence()
                if vertical:
                    for p in msg['layouts']:
                        p.update(mergeCue='drag', words=8)
                self.assertEqual(merge_cue.candidate(screen(vertical, reverse), msg), b+a if reverse else a+b)

    def test_ambiguous_or_no_arrow(self):
        self.assertIsNone(merge_cue.candidate(screen(pointer=False), evidence()))
        board = screen(pointer=False)
        cv.rectangle(board, (285, 626), (331, 654), (255,255,255), -1)
        self.assertIsNone(merge_cue.candidate(board, evidence()))
        board = screen()
        cv.line(board, (308, 616), (308, 664), (63,63,63), 9)
        self.assertIsNone(merge_cue.candidate(board, evidence()))

    def test_only_two_items(self):
        for marked in (True, False):
            for dim in (True, False):
                board = screen()
                tile(board, 220, 400, marked=marked)
                if dim:
                    board[350:450] //= 2
                self.assertIsNone(merge_cue.candidate(board, evidence()))
        self.assertIsNone(merge_cue.candidate(screen(fruit=False), evidence()))
        board = screen()
        tile(board, 396, 640, marked=False)
        self.assertIsNone(merge_cue.candidate(board, evidence()))

    def test_obscured_or_different(self):
        for color in ((20,120,240), (255,255,255), (120,140,80)):
            board = screen()
            cv.circle(board, (396, 635), 9, color, -1)
            self.assertIsNone(merge_cue.candidate(board, evidence()))
        board = screen()
        board[642:650, 171:268] = 25
        self.assertIsNone(merge_cue.candidate(board, evidence()))

    def test_rejects_other_layout_or_cost(self):
        board = screen()
        for index in (0, 1):
            for key, replacement in [('mergeCue','drag'), ('mergeCue','none'), ('spend',True),
                                     ('exactGoogle',True), ('exactStory',True), ('words',7),
                                     ('flags',[]), ('labels',[['play']])]:
                msg = evidence()
                msg['layouts'][index][key] = replacement
                self.assertIsNone(merge_cue.candidate(board, msg))
            for flag in ('age','purchase','tracking','privacy-risk','terms','connect','verify',
                         'loading','resource','data','accepted','settings','new-flag'):
                msg = evidence()
                msg['layouts'][index]['flags'].append(flag)
                self.assertIsNone(merge_cue.candidate(board, msg))

    def test_invalid_summary_and_frame(self):
        for msg in (None, {}, {'layouts': []}, {**evidence(), 'kind': 'blocked'},
                    {**evidence(), 'buttons': [[140, 700, 300, 90, 'green']]}):
            self.assertIsNone(merge_cue.candidate(screen(), msg))
        for frame in (None, screen().astype(np.float32), screen()[120:], screen()[:,:,0]):
            self.assertIsNone(merge_cue.candidate(frame, evidence()))


if __name__ == '__main__':
    unittest.main()
