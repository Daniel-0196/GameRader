import sys
import unittest
from pathlib import Path
import numpy as np
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'ops'))
from hk_redact import masked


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
    def test_sensitive_or_missing_signals_refuse_export(self):
        for i in range(2):
            for patch in [dict(flags=['login']),dict(flags=['data']),dict(flags=['play']),
                          dict(spend=True),dict(mergeCue='same'),dict(words=0),dict(labels=[['agree']])]:
                rows=self.pages.copy()
                rows[i]={**rows[i],**patch}
                self.assertIsNone(masked(self.frame,rows,self.regions))
        self.assertIsNone(masked(self.frame,self.pages,[]))
        self.assertIsNone(masked(self.frame,self.pages,[self.regions[0]]))
if __name__=='__main__':
    unittest.main()
