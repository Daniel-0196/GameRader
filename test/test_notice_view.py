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

    def test_suspect_symbol_proximity_is_diagnostic_only(self):
        f=np.zeros((1280,720,3),dtype=np.uint8)
        layout=[(None,[('$',8,[10,220,20,20]),('42',52,[50,220,20,20])])]
        checks=[]
        def read(data,mode):
            checks.append(mode)
            return notice.info(tsv('PRIVATE $1.99'))
        m=notice.inspect_marks(f,layout,[230,790,260,100],read)
        self.assertEqual(m['relation'],'apart')
        self.assertTrue(m['digits'])
        self.assertEqual(checks,[11,6,11,6])
        self.assertTrue(all(p['confidence']==95 and 'amount' in p['tags'] for p in m['probes']))
        for part in ['PRIVATE','1.99','220','790']:
            self.assertNotIn(part,str(m))
        for choice,value in [(None,'unknown'),([20,210,100,48],'inside'),([75,199,60,40],'near')]:
            self.assertEqual(notice.inspect_marks(f,layout,choice,read)['relation'],value)
        self.assertIsNone(notice.inspect_marks(f,[(None,[('Play',99,[0,0,54,36])])],None,read))
        r=notice.inspect_marks(f,[(None,[('$',20,[0,0,701,1020])])],None,read)
        self.assertFalse(r['digits'])
        self.assertEqual(r['probes'],[])
