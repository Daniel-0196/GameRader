"""Use only already observed scenes. No lookahead or repeated frames."""


class Sampler:
    def __init__(self, period=125, phase=0, burst=650):
        self.period = period
        self.next = phase * period / 100
        self.until = -1
        self.burst = burst

    def due(self, ms):
        if ms < self.next:
            return ms <= self.until
        self.next += (1 + (ms - self.next) // self.period) * self.period
        return True

    def observe(self, ms, scene):
        if scene in ("drag", "result"):
            self.until = ms + self.burst


def phases(frames, period, burst):
    # Reuse decoded observations to simulate 100 clock offsets on one movie.
    trials = []
    for phase in range(100):
        gate = Sampler(period, phase, burst)
        selected = []
        for index, frame in enumerate(frames):
            if gate.due(frame["ms"]):
                selected.append(index)
                gate.observe(frame["ms"], frame["scene"])
        trials.append(selected)
    return trials
