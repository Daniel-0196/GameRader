import sys
import unittest
from pathlib import Path
import numpy as np
import cv2 as cv
sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'ops'))
from vision_frames import extract, moments, location, windows, write_windows
import io
import struct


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

    def test_candidates_are_separate_and_time_ordered(self):
        for direction in (1,-1):
            stroke = [(320 + direction*i*5,640) for i in range(19)]
            positions = (stroke + [None]*6)*3
            strokes=windows(positions)
            self.assertEqual(len(strokes),2)
            for a,b,c in strokes:
                self.assertEqual([a[0]%25,b[0]%25,c[0]%25],[0,9,18])
                self.assertTrue(max(a)<min(b) and max(b)<min(c))
                self.assertTrue(all(2<=len(v)<=5 for v in (a,b,c)))
                self.assertTrue(all(i//25==a[0]//25 for i in a+b+c))
            self.assertNotEqual(strokes[0][0][0]//25,strokes[1][0][0]//25)

    def test_framing_and_index_correspondence(self):
        def frames(_):
            for i in range(50):
                frame=np.zeros((1280,720,3),np.uint8)
                if i%25<19:
                    cv.circle(frame,(210+(i%25)*5,601),31,(255,255,255),-1)
                yield frame
                frame.fill(0)
        strokes=extract(None,decode=frames,alternatives=True)
        buf=io.BytesIO()
        write_windows(buf,strokes)
        buf.seek(0)
        self.assertEqual(buf.read(5),b'GRF2\x02')
        for phases in strokes:
            self.assertEqual(len(phases),3)
            for options in phases:
                self.assertEqual(buf.read(1),bytes([len(options)]))
                for index,a in options:
                    i,n=struct.unpack('>HI',buf.read(6))
                    self.assertEqual(i,index)
                    self.assertEqual(buf.read(n),a.tobytes())
                    self.assertEqual(location(cv.imdecode(a,cv.IMREAD_COLOR))[0],179+(index%25)*5)
        self.assertFalse(buf.read())
