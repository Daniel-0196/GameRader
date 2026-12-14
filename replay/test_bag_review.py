import unittest

import numpy as np

from .bag_review import classify, measure


class ReviewTests(unittest.TestCase):
    def test_ocr_must_agree(self):
        self.assertEqual(classify(['Bag (Lv.3)', 'bag (lv. 3)'],
                                  ['Tap the bag.', 'tap the BAG']),
                         {'level':3, 'cues':['tap', 'bag']})
        self.assertEqual(classify(['lv.2', 'lv.3'], ['tap', 'private']), {'level':None, 'cues':[]})
        self.assertIsNone(classify(['lv.3 lv.2']*2, ['']*2)['level'])

    def test_uniform_overlay_not_enough(self):
        data = np.random.default_rng(47).integers(0, 256, (1280,720,3), dtype=np.uint8)
        observed = data.copy()
        observed[727:757,264:294] = 0
        result = measure(observed,data)
        self.assertTrue(result['uniform'])
        self.assertFalse(result['vacant'])
        self.assertEqual(result['hud'],[100]*3)
        observed[727:757,264:294] = [225,219,207]
        self.assertTrue(measure(observed,data)['vacant'])
        with self.assertRaises(ValueError):
            measure(observed[:300],data)

    def test_distinguish_specific_guide_from_generic_merge(self):
        current = 'Merge items next to the boxes to open them!'
        old = 'Merge the opened box with the same item.'
        self.assertIn('adjacent-boxes', classify(['']*2, [current, current.upper()])['cues'])
        for other in [old, 'Merge', current+' Pay', '']:
            self.assertNotIn('adjacent-boxes', classify(['']*2, [current,other])['cues'])
