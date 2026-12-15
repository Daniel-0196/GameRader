import sys, unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'ops'))
import entry_screen as screen

class Entry(unittest.TestCase):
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
