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

class InitialNotice(unittest.TestCase):
    def sample(self):
        page = {'controls': 1, 'squares': 0, 'basis': 'surface',
                'button': [{'tags': ['agree']}] * 4}
        box = [200, 880, 320, 77, 'green']
        message = ('before you continue please review our terms of service and privacy policy '
                   'we collect personal data by tapping accept you agree to these terms')
        words = [(w, 95, [200, 602, 38, 19]) for w in message.split()]
        layouts = [({'tags': ['notice', 'rule', 'data', 'agree']}, list(words)) for _ in range(2)]
        glyphs = {'basis': 1, 'probes': [[2, 96, 1, 6, 3, 1], [1, 25, 1, 7, 4, 1], [2, 95, 1, 6, 0, 1]]}
        return page, box, layouts, glyphs

    def test_terms_require_both_documents_and_the_primary_accept_label(self):
        self.assertEqual(intro.agreement(*self.sample()), 'matched')
        for omit in ['personal', 'privacy', 'terms', 'agree', 'collect', 'accept']:
            p, b, layouts, glyphs = self.sample()
            words = layouts[1][1]
            words[:] = [v for v in words if v[0] != omit]
            self.assertNotEqual(intro.agreement(p, b, layouts, glyphs), 'matched', omit)
        for probe in [[1, 7, 1, 7, 0, 1], [2, 90, 1, 7, 0, 1], [2, 96, 1, 6, 3, 1],
                      [11, 99, 1, 6, 0, 1], [2, 98, 1, 6, 0, 0]]:
            p, b, layouts, glyphs = self.sample()
            glyphs['probes'][2] = probe
            self.assertEqual(intro.agreement(p, b, layouts, glyphs), 'button')

    def test_legal_document_is_not_a_grant_for_age_or_optional_processing(self):
        for restriction in ('third party', 'ads', 'pay', 'allow', 'notification', 'marketing',
                            'tracking', 'age', 'settings', 'collect email', 'parent', 'subscribe',
                            'sign in', 'decline', 'accept all', 'optional', 'location', 'sharing'):
            p, b, layouts, glyphs = self.sample()
            layouts[1][1].append((restriction, 0, [180, 600, 90, 28]))
            self.assertEqual(intro.agreement(p, b, layouts, glyphs), 'choice', restriction)
        for field, n in [('controls', 2), ('squares', 1)]:
            p, b, layouts, glyphs = self.sample()
            p[field] = n
            self.assertEqual(intro.agreement(p, b, layouts, glyphs), 'choice')

class TitleInput(unittest.TestCase):
    def test_rejected_first_image_consumes_the_whole_request(self):
        data = struct.pack('>I', 3) + b'png' + struct.pack('>I', 2**20) + b'x' * 2**20
        stream = io.BytesIO(data)
        f = np.ones((1280, 720, 3), dtype=np.uint8)
        with patch.object(intro, 'decode', return_value=f):
            self.assertEqual(intro.inspect(stream, lambda *_: ('price', None)), {'stage': 'price'})
        self.assertEqual(stream.tell(), len(data))
        self.assertFalse(f.any())

    def test_only_a_category_is_retained_when_a_number_is_near_a_button(self):
        p, b, layouts = prompt()
        reasons = []
        layouts[0][1].append(('19', 18, [267, 829, 11, 22]))
        self.assertEqual(intro.qualify(p, b, layouts, reasons), 'price')
        self.assertEqual(reasons, ['near-number'])
        layouts[1][1].append(layouts[0][1].pop())
        self.assertEqual(intro.qualify(p, b, layouts, reasons), 'price')
        self.assertEqual(reasons[-1], 'charge-label')

class Footer(unittest.TestCase):
    def test_installed_build_is_not_a_price(self):
        for text in ['1.60.0', 'v1.60.0', 'ver.1.60.0']:
            p, b, layouts = prompt()
            layouts[0][1].append((text, 92, [42, 1230, 120, 29]))
            self.assertEqual(intro.qualify(p, b, layouts), 'matched', text)

    def test_never_suppress_similar_amounts_or_numbers_near_control(self):
        for label in ['1.60', '1.60.00', '1.60.1', '$1.60.0', '2.00', '1.60.0 HKD', '1,60', 'VIP', 'coins',
                      'buy', '2.10.4', 'USD', '1.60.0$', '1.60.0 $', '1.60.0 1.60']:
            p, b, layouts = prompt()
            layouts[0][1].append((label, 94, [30, 1230, 105, 30]))
            self.assertEqual(intro.qualify(p, b, layouts), 'price', label)
        for location, conf in [([215, 854, 140, 24], 97), ([112, 1040, 140, 25], 88),
                               ([30, 1230, 105, 30], 39), ([200, 1150, 98, 67], 91)]:
            p, b, layouts = prompt()
            layouts[0][1].append(('1.60.0', conf, location))
            self.assertEqual(intro.qualify(p, b, layouts), 'price')
        p, b, layouts = prompt()
        layouts[0][1].extend([('1.60.0', 95, [20, 1220, 90, 31]), ('$', 12, [115, 1220, 25, 31])])
        self.assertEqual(intro.qualify(p, b, layouts), 'price')

class ChargeScan(unittest.TestCase):
    def test_diagnostic_can_never_return_ocr_or_dismiss_a_charge(self):
        p, b, layouts=prompt()
        frame=np.zeros((1280,720,3),np.uint8)
        layouts[0][1].append(('¢',9,[85,154,21,18]))
        layouts[0][1].append(('PRIVATE',96,[240,90,25,70]))
        def read(*_):
            return {'tags':[]}, [('text',82,[10,40,120,25])]
        self.assertEqual(intro.qualify(p,b,layouts),'price')
        self.assertEqual(intro.scan_unit(frame,layouts,b,read),[1,9,1,0,0,4,0,0])
        self.assertEqual(intro.qualify(p,b,layouts),'price')
        layouts[1][1].extend([('vip',84,[318,824,52,18]),('9',60,[279,810,30,40])])
        def alert(*_):
            return {'tags':['store']},[('1.00',65,[110,90,25,17])]
        self.assertEqual(intro.scan_unit(frame,layouts,b,alert),[3,84,2,2,1,4,4,4])

class ChargeContext(unittest.TestCase):
    def test_adjacent_is_not_necessarily_a_price_but_still_never_unlocks(self):
        frame=np.zeros((1280,720,3),np.uint8)
        for token,cost,inline in [('¢',[34,125,30,24],0),('₹',[109,155,36,20],1),('₩99',[10,420,55,55],1)]:
            p,b,layouts=prompt()
            layouts[0][1].extend([(token,67,[85,154,21,18]),('199',38,cost)])
            def read(*_):
                return {'tags':[]},[('PRIVATE',70,[8,8,70,70])]
            scan=intro.scan_unit(frame,layouts,b,read,context=True)
            self.assertEqual(len(scan),19)
            self.assertEqual(scan[10],inline)
            self.assertEqual(scan[-3:],[3,0,0])
            self.assertTrue(all(type(n) is int for n in scan))
            self.assertEqual(intro.qualify(p,b,layouts),'price')
    def test_cropped_values_are_not_returned_even_on_repeat(self):
        p,b,layouts=prompt()
        layouts[0][1].append(('₱',67,[85,154,21,18]))
        def read(*_):
            return {'tags':['symbol']},[('₱12345678',98,[0,0,110,52])]
        scan=intro.scan_unit(np.zeros((1280,720,3),np.uint8),layouts,b,read,context=True)
        self.assertEqual(scan[-3:],[3,3,3])
        self.assertNotIn('12345678',str(scan))

class BackgroundDigits(unittest.TestCase):
    def probe(self, token='m3r', change=None, last=None):
        p,b,layouts=prompt()
        mark=('¢',65,[20,182,75,18])
        layouts[0][1].extend([mark,(token,72,[85,210,40,24])])
        if change:
            change(layouts)
        frame=np.zeros((1280,720,3),np.uint8)
        def safe(*_):
            return {'tags':[]},[('artwork',75,[0,0,35,18])]
        scan=intro.scan_unit(frame,layouts,b,safe,context=True)
        art=intro.separate_number(frame,layouts,b,scan,last or safe)
        return intro.qualify(p,b,layouts,illustration=art),scan

    def test_background_must_be_unrelated_to_any_repeatable_price(self):
        stage,scan=self.probe()
        self.assertEqual(stage,'matched')
        self.assertEqual(scan[19:],[0,0,2,0,0])
        for val in ['5','10','0.99','4,50','5.99usd','r99','99p','1.0','€3','free trial 9','pay3.99']:
            self.assertNotEqual(self.probe(val)[0],'matched',val)
        for response in ['3','2.99','cost','coins','buy','vip','¢','login','12:34','payment']:
            self.assertNotEqual(self.probe(last=lambda *_:({'tags':[]},[(response,1,[])]))[0],'matched',response)
        self.assertNotEqual(self.probe(last=lambda *_:({'tags':[]},[]))[0],'matched')

    def test_never_discard_an_aligned_amount_or_its_surrounding_controls(self):
        def replace_mark(token,c,rect):
            return lambda layouts:layouts[0][1].__setitem__(-2,(token,c,rect))
        for replace in [replace_mark('₹',93,[20,182,75,18]),replace_mark('¢',60,[20,182,23,24]),
                        replace_mark('¢',11,[10,214,75,18]),replace_mark('¢',14,[260,812,78,19]),
                        lambda layouts:layouts[1][1].append(('₱',1,[23,182,75,18])),
                        lambda layouts:layouts[1][1].append(('buy',98,[133,667,110,32]))]:
            self.assertNotEqual(self.probe(change=replace)[0],'matched')

class ClippedNumber(unittest.TestCase):
    def test_incomplete_or_oversized_regions_never_release_play(self):
        for area in ([0,210,105,33],[16,209,318,30],[36,215,73,190]):
            p,b,layouts=prompt()
            layouts[0][1].extend([('¢',67,[20,182,75,18]),('ab3r',79,area)])
            frame=np.zeros((1280,720,3),np.uint8)
            def read(*_):
                return {'tags':[]},[('illustration',77,[9,9,25,12])]
            scan=intro.scan_unit(frame,layouts,b,read,context=True)
            self.assertIsNone(intro.separate_number(frame,layouts,b,scan,read))
            self.assertEqual(len(scan),29)
            self.assertEqual(scan[26:],[2,0,0])
            self.assertEqual(intro.qualify(p,b,layouts),'price')
