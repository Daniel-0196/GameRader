import sys, unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'ops'))
import entry_screen as screen

class Entry(unittest.TestCase):
    def test_story_variants_require_the_whole_line(self):
        def page(phrase, confidence=96):
            tsv='head\n'+''.join(f'5\t1\t1\t1\t1\t{i+1}\t{150+75*i}\t940\t55\t28\t{confidence if i==1 else 96}\t{word}\n'
                                   for i,word in enumerate(phrase.split()))
            return screen.parse(tsv)
        def proposal(a,b):
            return screen.candidates(dict(layouts=[a,b],buttons=[],detail=[]))[0]
        for text in ['Touch anywhere to continue!', 'Tap the screen to continue', 'Tap to continue']:
            good=page(text)
            self.assertEqual(proposal(good,good),'story')
            for other in [page(text,35),page(text+' $5'),page('Agree to continue'),page(text+' ad')]:
                self.assertNotEqual(proposal(good,other),'story')
        self.assertNotEqual(proposal(page('Touch to continue'),page('Tap to continue')),'story')

    def test_redaction(self):
        tsv='head\n'+''.join(f'5\t1\t1\t1\t{i}\t1\t10\t100\t82\t30\t96.5\t{word}\n' for i,word in
                enumerate(['Terms','Privacy','Accept','PRIVATE','1234567','Personalized','Age','Login','payment']))
        result=screen.parse(tsv)
        self.assertNotIn('PRIVATE',str(result))
        self.assertNotIn('1234567',str(result))
        for tag in ['terms','privacy','age','privacy-risk','tracking','connect','purchase']:
            self.assertIn(tag,result['flags'])
        self.assertEqual(result['labels'][0],['accept',10,100,82,30,96,1])
    def test_no_picture(self):
        with self.assertRaises(ValueError):
            screen.examine(b'wrong')
if __name__=='__main__':unittest.main()

class Evidence(unittest.TestCase):
    def test_only_closed_categories_confidence_and_line_role(self):
        words=[('$',None,17,(1,)),('sensitive-secret',None,22,(1,)),('play',None,90,(2,)),
               ('personal',None,79,(3,)),('data',None,85,(3,)),('permission',None,90,(4,))]
        result=screen.evidence(words)
        self.assertIn(['symbol',0,0],result)
        self.assertIn(['personal',1,0],result)
        self.assertIn(['choice',2,1],result)
        self.assertIn(['play',2,1],result)
        self.assertNotIn('sensitive',str(result))
        self.assertIn(['amount',2,1],screen.evidence([('$3.99',None,87,(1,))]))

class Surface(unittest.TestCase):
    def test_no_raw_data_or_geometry(self):
        pages=[{'words':0},{'words':999}]
        black=screen.np.zeros((1280,720,3),dtype='uint8')
        self.assertEqual(screen.surface(black,pages,[]),[0,0,100,0,0,0,0,99,0])
        self.assertEqual(screen.surface(255-black,pages,[]),[255,0,0,100,0,0,0,99,0])
        black[::8]=[255,120,30]
        n=screen.surface(black,pages,[[200,720,235,80,'blue']])
        self.assertGreater(n[4],0)
        self.assertGreater(n[5],5)
        self.assertEqual(n[8],1)
        self.assertEqual(len(n),9)
        with self.assertRaises(ValueError):
            screen.surface(black[:40],pages,[])
