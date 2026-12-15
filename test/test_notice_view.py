import unittest
import sys
from pathlib import Path
import numpy as np
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'ops'))
import notice_view as notice


def tsv(text):
    return 'head\n'+''.join(f'5\t1\t1\t1\t0\t{i}\t250\t872\t85\t37\t95\t{word}\n'
                           for i,word in enumerate(text.split()))


class Notices(unittest.TestCase):
    def test_text_is_not_reported(self):
        body='I agree to personal data collection and optional tracking for PRIVATE@EXAMPLE $9.99'
        p,_=notice.info(tsv(body))
        self.assertTrue({'sensitive','data','agree','optional','amount','symbol'}<=set(p['tags']))
        self.assertNotIn('PRIVATE',str(p))
        self.assertEqual(p['choice'],'other')
        for text,choice in [('Accept','accept'),('I Agree','i-agree'),('Agree & Continue','agree-continue'),
                            ('Accept All','accept-all'),('Accept and pay','other'),('Play','play')]:
            self.assertEqual(notice.info(tsv(text))[0]['choice'],choice)

    def test_region_is_not_a_button(self):
        f=np.zeros((1280,720,3),dtype=np.uint8)
        read=lambda *_:notice.info(tsv('Play'))
        p,_=notice.page(f,b'png',read,lambda _:[])
        self.assertEqual(p['basis'],'word')
        self.assertEqual(p['controls'],0)
        self.assertEqual([v['choice'] for v in p['button']],['play']*4)
        p,_=notice.page(f,b'png',read,lambda _:[[125,860,280,88,'blue']])
        self.assertEqual(p['basis'],'surface')
        p,_=notice.page(f,b'png',read,lambda _:[[125,860,280,88,'blue'],[150,970,250,60,'orange']])
        self.assertEqual(p['basis'],'none')
        self.assertEqual(p['button'],[])
