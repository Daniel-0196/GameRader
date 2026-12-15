import io
import struct
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'ops'))
import intro


def prompt():
    box = [280, 810, 160, 65]
    hit = ('play', 96, [304, 822, 112, 41])
    parts = [({'tags': ['agree', 'play']}, [hit, ('agree', 23, [24, 200, 77, 19])]),
             ({'tags': ['symbol', 'play']}, [hit, ('$', 12, [478, 870, 22, 22])])]
    button = [{'choice': 'play', 'words': 1, 'conf': c, 'tags': ['play']} for c in (96, 94, 89, 96)]
    p = {'basis': 'word', 'controls': 0, 'squares': 0, 'button': button,
         'marks': {'relation': 'near', 'digits': False,
                   'probes': [{'tags': [], 'digits': i == 2, 'confidence': 0} for i in range(4)]}}
    return p, box, parts


class Title(unittest.TestCase):
    def test_repeated_label_and_isolated_weak_fragment(self):
        self.assertEqual(intro.qualify(*prompt()), 'matched')
        p, box, layouts = prompt()
        layouts[1][1].pop()
        layouts[1][0]['tags'] = ['play']
        del p['marks']
        self.assertEqual(intro.qualify(p, box, layouts), 'matched')

    def test_price_context_is_required(self):
        for relation in ['inside', 'unknown']:
            p, b, frames = prompt()
            p['marks']['relation'] = relation
            self.assertEqual(intro.qualify(p, b, frames), 'price')
        for key, value in [('digits', True), ('probes', [])]:
            p, b, frames = prompt()
            p['marks'][key] = value
            self.assertEqual(intro.qualify(p, b, frames), 'price')
        for change in [{'confidence': 1}, {'digits': True}, {'tags': ['symbol']}, {'tags': ['cost']}]:
            p, b, frames = prompt()
            p['marks']['probes'][0].update(change)
            self.assertEqual(intro.qualify(p, b, frames), 'price')
        for words in [[('$', 2, [40, 545, 12, 15])], [('3', 12, [265, 828, 10, 33])]]:
            p, b, frames = prompt()
            frames[0][1].extend(words)
            self.assertEqual(intro.qualify(p, b, frames), 'price')

    def test_duplicate_label_optional_and_cost_text_do_not_pass(self):
        for sentinel in ('play', 'pay', 'free trial', 'purchases', '1.99', 'offer', 'account', 'track',
                         'premium', 'privacy', 'login', 'sign in', 'terms', 'age', 'link', 'ads', 'vendor',
                         'optional', 'energy', 'tap to claim', 'confirm', 'allow', 'accept', 'agree', 'verify'):
            p, b, frames = prompt()
            frames[0][1].append((sentinel, 94, [140, 550, 10, 45]))
            import re
            tags = frames[0][0]['tags']
            tags.extend(k for k, v in intro.notice.TOPICS.items() if re.search(v, sentinel))
            self.assertNotEqual(intro.qualify(p, b, frames), 'matched', sentinel)
        for key, value in [('controls', 1), ('squares', 1), ('basis', 'surface')]:
            p, b, frames = prompt()
            p[key] = value
            self.assertEqual(intro.qualify(p, b, frames), 'choice')

    def test_two_identical_regions_no_output_on_difference(self):
        data = (struct.pack('>I', 3)+b'png')*2
        b = prompt()[1]
        check = lambda *_: ('matched', b)
        for changed in (False, True):
            f = np.ones((1280, 720, 3), dtype=np.uint8)
            g = f.copy()
            g[100, 250] = 18
            if changed:
                g[830, 366] = 29
            with patch.object(intro, 'decode', side_effect=[f, g]):
                expected = {'stage': 'moved'} if changed else {'stage': 'matched', 'box': b}
                self.assertEqual(intro.inspect(io.BytesIO(data), check), expected)
            self.assertEqual(f.sum()+g.sum(), 0)

    def test_all_four_button_crops_required(self):
        for key, value in [('choice', 'agree'), ('conf', 76), ('words', 2), ('tags', ['play', 'cost'])]:
            p, b, frames = prompt()
            p['button'][2][key] = value
            self.assertEqual(intro.qualify(p, b, frames), 'button')
