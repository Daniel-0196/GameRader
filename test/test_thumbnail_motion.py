from io import BytesIO
from pathlib import Path
import struct
import sys
import unittest
import cv2 as cv
import numpy as np
sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'ops'))
from thumbnail_motion import observations, propose, read_views


def frame(x, y, shape=(384,216,3)):
    img = np.zeros(shape, np.uint8)
    cv.circle(img,(x+10,y+10),10,(255,255,255),-1)
    cv.circle(img,(42,115),10,(230,230,230),-1)
    ok, png=cv.imencode('.png', img)
    assert ok
    return struct.pack('>I', len(png)) + png.tobytes()


class Control(unittest.TestCase):
    def test_movement_without_reference(self):
        for xy in [[(116,155),(129,155),(142,155)], [(125,210),(114,210),(102,210)],
                   [(95,151),(95,162),(95,174)]]:
            views=read_views(BytesIO(b''.join(frame(x,y) for x,y in xy)))
            point=lambda a:[round(a[0]*999/215), round(a[1]*999/383)]
            self.assertEqual(propose(views), {'action':'drag','from':point(xy[0]),'to':point(xy[-1])})

    def test_missing_and_ambiguous(self):
        a,b,c=(50,120,290),(63,119,284),(76,120,301)
        for views in ([[a],[a],[a]], [[a,b],[a,b],[a,c]], [[a],[b],[]],
                      [[a],[(63,144,310)],[c]], [[a],[c],[b]], [[a],[b],[(76,120,160)]],
                      [[a],[b,b],[c]],[[a]*7,[b],[c]]):
            self.assertEqual(propose(views), {'action':'wait'})

    def test_only_exact_three_thumbnails(self):
        f=frame(99,172)
        for data in [f*2, f*4, f*3+b'x', frame(55,95,(456,432,3))*3,
                     f[:4]+b'bad'+f[7:]+f*2, struct.pack('>I',450000)]:
            with self.assertRaises((ValueError,struct.error)):
                read_views(BytesIO(data))
        with self.assertRaises(ValueError):
            observations(np.empty((456,432,3),np.uint8))
        with self.assertRaises(ValueError):
            propose([[],[]])
