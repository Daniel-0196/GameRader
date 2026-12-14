import unittest

from .sampling import Sampler, phases


class SamplingTests(unittest.TestCase):
    def test_gap_does_not_create_extra_ticks(self):
        gate = Sampler()
        self.assertTrue(gate.due(0))
        self.assertFalse(gate.due(90))
        self.assertTrue(gate.due(480))
        self.assertFalse(gate.due(481))
        self.assertTrue(gate.due(500))

    def test_only_selected_frames_trigger_burst(self):
        frames = [{"ms": ms, "scene": "drag" if ms == 60 else "fold"}
                  for ms in range(0, 301, 60)]
        selected = phases(frames, 125, 650)
        self.assertEqual(selected[0], [0, 3, 5])
        self.assertEqual(selected[40], [1, 2, 3, 4, 5])

    def test_burst_expires_and_retains_clock_phase(self):
        gate = Sampler()
        self.assertTrue(gate.due(0))
        gate.observe(0, "result")
        self.assertTrue(gate.due(60))
        self.assertTrue(gate.due(650))
        self.assertFalse(gate.due(651))
        self.assertTrue(gate.due(750))
