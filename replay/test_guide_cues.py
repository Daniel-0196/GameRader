import unittest

from .guide_cues import classify


class GuideCueTests(unittest.TestCase):
    phrase = 'Merge items next to the boxes to open them!'

    def test_only_exact_pair_identifies_reviewed_guide(self):
        altered = '   MERGE items, next\n to the BOXES to open them。'
        self.assertEqual(classify((self.phrase, altered)), {'phase':'adjacent-boxes','cost':'free'})
        for other in ('', 'Merge!', self.phrase + ' 2', self.phrase + ' extra',
                      self.phrase + ' 字', self.phrase + ' +', self.phrase.replace('boxes','box')):
            result = classify([self.phrase, other])
            self.assertNotEqual(result['phase'], 'adjacent-boxes')
            self.assertNotEqual(result['cost'], 'free')

    def test_either_reading_can_block(self):
        for cost, terms in [('sensitive', ['PAYMENT', 'buy', 'log-in', '登录', 'watch an ad']),
                            ('premium', ['💎', 'diamond', '3 gems', '10gems', '钻石', '＄2']),
                            ('energy', ['⚡️', 'lightning', '体力', 'stamina', 'energy1', 'ENERGY']),
                            ('unknown', ['costs 1', 'spend', 'confirm'])]:
            for term in terms:
                pair = [self.phrase, self.phrase + ' ' + term]
                for readings in [pair, pair[::-1]]:
                    self.assertEqual(classify(readings), {'phase':'hold','cost':cost})

    def test_descriptive_phases_only(self):
        for text, phase in [('Tap the bag to get items!', 'generator'),
                            ('Tap the generator', 'generator'),
                            ('No free generator', 'generator'),
                            ('Tap the generator for free in 5 minutes', 'generator'),
                            ('Deliver this order!', 'order'),
                            ('Merge these items!', 'other-merge')]:
            self.assertEqual(classify([text]*2), {'phase':phase,'cost':'unknown'})
        free = 'Tap the generator for free!'
        self.assertEqual(classify([free]*2), {'phase':'generator','cost':'free'})
        self.assertEqual(classify([free,'Tap the generator'])['cost'], 'unknown')
        for pair in [['Merge','Order'], ['Tap the generator to fill an order']*2, ['','']]:
            self.assertEqual(classify(pair), {'phase':'unknown','cost':'unknown'})

    def test_invalid_input_and_no_text_echo(self):
        for invalid in (None, 'ab', [self.phrase], ['x']*3, ['', 0], ['a'*8193,'']):
            self.assertEqual(classify(invalid), {'phase':'hold','cost':'unknown'})
        self.assertEqual(classify(['login PRIVATE_TEXT','']), {'phase':'hold','cost':'sensitive'})
