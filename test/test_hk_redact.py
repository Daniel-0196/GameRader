import sys
import unittest
from pathlib import Path
import numpy as np
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'ops'))
from hk_redact import masked, panel_pixels


class Redaction(unittest.TestCase):
    def setUp(self):
        self.frame=np.full((1280,720,3),153,np.uint8)
        self.pages=[dict(words=1,flags=[],labels=[],spend=False,mergeCue='none') for _ in range(2)]
        self.regions=[(100,400,60,60),(500,700,40,40)]
    def test_edges_and_both_layouts_are_masked(self):
        out=masked(self.frame,self.pages,self.regions)
        self.assertEqual(out.shape,(384,216,3))
        self.assertEqual(out[100,100,0],153)
        for x,y in [(10,10),(210,355),(39,126),(156,215)]:
            self.assertFalse(out[y,x,:].any())
    def test_local_view_only_uses_the_same_masked_pixels(self):
        with self.assertRaises(ValueError):
            panel_pixels(self.frame)
        self.frame[:]=(75,128,251)
        self.assertIsNotNone(masked(self.frame,self.pages,self.regions))
        pixels=panel_pixels(self.frame)
        self.assertEqual(pixels.shape,(456,432,3))
        self.assertEqual(tuple(pixels[34,45]),(251,128,75))
        for x,y in [(120,430),(519,715)]:
            self.assertFalse(pixels[int((y-268)*.6),int(x*.6)].any())
        self.frame[1279,0]=1
        with self.assertRaises(ValueError):
            panel_pixels(self.frame)
    def test_sensitive_or_missing_signals_refuse_export(self):
        for i in range(2):
            for patch in [dict(flags=['login']),dict(flags=['data']),dict(flags=['play']),
                          dict(spend=True),dict(mergeCue='same'),dict(words=0),dict(labels=[['agree']])]:
                rows=self.pages.copy()
                rows[i]={**rows[i],**patch}
                self.assertIsNone(masked(self.frame,rows,self.regions))
        self.assertIsNone(masked(self.frame,self.pages,[]))
        self.assertIsNone(masked(self.frame,self.pages,[self.regions[0]]))
    def test_blocked_returns_one_code_and_no_pixels(self):
        for code,patch in [(21,dict(flags=['PRIVATE'])),(21,dict(labels=['PRIVATE'])),
                           (22,dict(spend=True)),(24,dict(mergeCue='same'))]:
            report=[]
            pages=[dict(self.pages[0],**patch),self.pages[1]]
            self.assertIsNone(masked(self.frame.copy(),pages,self.regions,report=report))
            self.assertEqual(report,[code])
        report=[]
        self.assertIsNone(masked(self.frame,self.pages,[(1,6,708,1250),self.regions[1]],report=report))
        self.assertEqual(report,[25])
if __name__=='__main__':
    unittest.main()
