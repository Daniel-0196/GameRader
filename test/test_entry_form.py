import sys, unittest
from pathlib import Path
import cv2 as cv
import numpy as np

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'ops'))
from entry_form import refine, unique_button


class Form(unittest.TestCase):
    def test_border_cannot_supply_a_label_and_body_words_are_not_button_text(self):
        frame=np.zeros((1280,720,3),dtype=np.uint8)
        c=[174,845,372,110,'green']
        cv.rectangle(frame,(174,845),(545,954),(255,255,255),6)
        body={'labels':[['accept',200,511,90,30,92,15]]}
        untouched=refine(frame,[body,body],[c],lambda *_:self.fail())
        self.assertFalse(untouched['probes'])
        cv.putText(frame,'Accept',(280,907),cv.FONT_HERSHEY_DUPLEX,1.32,(255,255,255),3)
        reader=lambda *_:({'choice':'accept','conf':93,'words':1,'text':'PRIVATE'},None)
        result=refine(frame,[body,body],[c],reader)
        self.assertEqual(len(result['probes']),3)
        self.assertTrue(all(r[:3]==[2,93,1] and r[4]==1 and r[5] for r in result['probes']))
        self.assertEqual(result['registered'],[[0,0,0],[0,0,0]])
        self.assertNotIn('PRIVATE',str(result))
        self.assertIsNone(refine(frame,[body,body],[c,c],reader))

    def test_play_word_does_not_prove_a_button(self):
        p={'labels':[['play',340,812,88,34,95,1]]}
        self.assertEqual(unique_button([p,p],[])[0],2)
        self.assertEqual(unique_button([p,{'labels':[]}],[])[0],0)
