import unittest
from unittest.mock import patch
import numpy as np

from .tutorial import Adjacent, after, opening, status


def fixture():
    frame = np.random.default_rng(7).integers(0, 220, (1280,720,3), dtype=np.uint8)
    frame[721:762,258:298]=[72,70,66]
    region=frame[708:777,326:476]
    region[:]=region//2+120
    return frame


class TutorialTests(unittest.TestCase):
    def test_still_pair_and_revoke(self):
        f=fixture()
        board=Adjacent(f)
        self.assertEqual(board.observe(f)['open'],[])
        self.assertEqual(board.observe(f)['open'],[31])
        hand=f.copy()
        hand[708:777,420:466]=240
        self.assertEqual(board.observe(hand)['open'],[])
        for index in [(slice(538,620),slice(289,639)),(slice(708,777),slice(407,476)),
                      (slice(47,69),slice(166,212)),(slice(1135,1165),slice(173,390)),
                      (slice(716,765),slice(260,296))]:
            changed=f.copy()
            changed[index]=0
            self.assertEqual(board.observe(changed)['scene'],'outside')

    def test_next_stage_is_not_a_receipt(self):
        f=fixture()
        with patch('replay.tutorial.find_hint',return_value={'phase':'generator','cost':'unknown'}):
            self.assertFalse(after(f,f)['sourceEmpty'])
            g=f.copy()
            g[721:762,338:382]=[72,70,66]
            self.assertTrue(after(g,f)['sourceEmpty'])

    def test_old_merge_even_with_the_right_phrase_is_refused(self):
        f=fixture()
        with patch('replay.tutorial.labels',return_value=['Merge items next to the boxes to open them!']*2):
            self.assertFalse(opening(f,f)['ok'])

    def test_status_rejects_unrelated_hud_without_ocr(self):
        original = fixture()
        changed = original.copy()
        changed[47:69, 166:212] = 0
        cue = {'phase':'generator', 'cost':'unknown'}
        with patch('replay.tutorial.find_hint', return_value=cue) as detect:
            self.assertEqual(status(changed, original), {'phase':'hold', 'cost':'unknown'})
            detect.assert_not_called()
            self.assertEqual(status(original, original), cue)
            detect.assert_called_once()
