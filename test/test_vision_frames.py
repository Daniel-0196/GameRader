import sys
import unittest
from pathlib import Path
import numpy as np
import cv2 as cv
sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'ops'))
from vision_frames import extract, moments, location


class Frames(unittest.TestCase):
    def test_preserve_either_direction_without_ordering_by_coordinate(self):
        for sign in (1,-1):
            pts = [None]*3 + [(80 + sign*i*10, 30) for i in range(9)] + [None]*5
            self.assertEqual(moments(pts), (3,7,11))
            pts[5] = None
            self.assertEqual(moments(pts), (3,7,11))

    def test_ambiguous_or_incomplete(self):
        for seq in ([None]*45, [(4, 4)]*20, [(0, 0),(30, 0),(60, 0)]*6,
                    [(20, 20),(88, 88)]*17, [(12,1)]*9+[(100,1)]*9):
            with self.assertRaises(ValueError):
                moments(seq)
        image = np.zeros((1280,720,3), np.uint8)
        cv.circle(image,(180,99),30,(255,255,255),-1)
        self.assertIsNone(location(image))
        cv.circle(image,(180,600),30,(255,255,255),-1)
        self.assertIsNotNone(location(image))
        cv.circle(image,(280,600),30,(255,255,255),-1)
        self.assertIsNone(location(image))

    def test_temporal_extract_without_raw_disk_files(self):
        def frames(_):
            for i in range(48):
                frame=np.zeros((1280,720,3),np.uint8)
                if 5<=i<=13:
                    cv.circle(frame,(420-i*10,600),30,(244,244,244),-1)
                yield frame
                frame.fill(0)
        images=extract(None,decode=frames)
        self.assertEqual(len(images),3)
        samples=[location(cv.imdecode(x,cv.IMREAD_COLOR))[0] for x in images]
        self.assertEqual([samples[0]-samples[1],samples[1]-samples[2]],[40,40])
        with self.assertRaises(ValueError):
            extract(None,decode=lambda _:[])
