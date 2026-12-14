import unittest

import numpy as np

from .vision import ICON_RADIUS, MAX_MAE, icon_matches, possible, prepare_icons


class PrefilterTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.n = 2 * ICON_RADIUS
        rng = np.random.default_rng(381)
        cls.icons = rng.integers(20, 220, (4, cls.n, cls.n, 3), dtype=np.uint8)
        cls.refs = prepare_icons(cls.icons)

    def test_no_missed_matches_at_any_offset(self):
        # A uniform shift of seven is just inside the strict MAE limit.
        for y in range(15):
            for x in range(15):
                index = (y*15 + x) % len(self.icons)
                area = np.zeros((72, 72, 3), dtype=np.uint8)
                icon = self.icons[index]
                area[y:y+self.n, x:x+self.n] = icon + (MAX_MAE - 1)
                self.assertTrue(icon_matches(area, icon))
                self.assertTrue(possible(area, self.refs)[index], (index, x, y))

    def test_reject_at_exact_threshold_in_either_direction(self):
        for shift in (MAX_MAE, -MAX_MAE):
            area = (self.icons[0].astype(np.int16) + shift).astype(np.uint8)
            self.assertFalse(icon_matches(area, self.icons[0]))
            self.assertFalse(possible(area, self.refs)[0])

    def test_channel_differences_cannot_cancel(self):
        area = self.icons[1].copy()
        area[:, :, 0] += 18
        area[:, :, 2] -= 18
        self.assertFalse(possible(area, self.refs)[1])

    def test_prefilter_hit_still_requires_correlation(self):
        # Reorder pixels within each quadrant. Its sums stay unchanged.
        r = ICON_RADIUS
        area = self.icons[2].reshape(2, r, 2, r, 3)[:, ::-1, :, ::-1].reshape(self.n, self.n, 3)
        self.assertTrue(possible(area, self.refs)[2])
        self.assertFalse(icon_matches(area, self.icons[2]))
