"""Yumtopia 720x1280, English paper-bag tutorial. Pixel observations only."""
import cv2 as cv
import numpy as np


def check_size(frame):
    if frame is None or frame.shape != (1280, 720, 3):
        raise ValueError("Expected native 720x1280 BGR frame")


def patch(frame, index, radius):
    x, y = 116 + index % 7 * 81, 420 + index // 7 * 81
    return frame[y-radius:y+radius, x-radius:x+radius]


def prompt(frame, level):
    y = 455 if level == 1 else 565
    return frame[y:y+82, 291:637].copy()


def similar(a, b, threshold):
    return cv.matchTemplate(a, b, cv.TM_CCOEFF_NORMED)[0, 0] >= threshold


ICON_RADIUS = 29
MAX_MAE = 8


def quadrants(image):
    # Every valid offset of a 58x58 template. Each quadrant is 29x29.
    r = ICON_RADIUS
    grid = cv.integral(image, sdepth=cv.CV_32S)
    tiles = grid[r:, r:] + grid[:-r, :-r] - grid[:-r, r:] - grid[r:, :-r]
    return (tiles[:-r, :-r], tiles[:-r, r:], tiles[r:, :-r], tiles[r:, r:])


def prepare_icons(icons):
    # Per quadrant, shape (icons, 1, 1, channels) for broadcasting across offsets.
    return tuple(np.stack(part) for part in zip(*(quadrants(icon) for icon in icons)))


def possible(area, refs):
    # By the triangle inequality, abs(sum of differences) never exceeds
    # sum of absolute differences. Reject only if no offset can pass MAE.
    score = sum(np.abs(q - ref) for q, ref in zip(quadrants(area), refs))
    limit = MAX_MAE * (2 * ICON_RADIUS)**2 * area.shape[2]
    return np.any(score.sum(axis=-1) < limit, axis=(1, 2))


def icon_matches(area, icon):
    scores = cv.matchTemplate(area, icon, cv.TM_CCOEFF_NORMED)
    _, score, _, (x, y) = cv.minMaxLoc(scores)
    # Normalized correlation alone also matches dimmed and unavailable items.
    if score < 0.955:
        return False
    h, w = icon.shape[:2]
    return cv.norm(area[y:y+h, x:x+w], icon, cv.NORM_L1) / icon.size < MAX_MAE


def blank(tile):
    mean, std = cv.meanStdDev(tile)
    return std.max() < 7 and np.abs(mean.ravel() - [225, 219, 207]).max() < 9


class Tutorial:
    def __init__(self, first, second):
        check_size(first)
        check_size(second)
        self.prompts = [prompt(first, 1), prompt(second, 2)]
        self.header = first[:94].copy()
        self.label = second[1135:1165, 173:390].copy()
        # Manually labelled examples from two local references only. The
        # inference pass searches all 63 positions, not these four positions.
        self.examples = [
            ("fold", patch(first, 23, ICON_RADIUS).copy()),
            ("fold", patch(first, 30, ICON_RADIUS).copy()),
            ("open", patch(second, 30, ICON_RADIUS).copy()),
            ("socket", patch(second, 31, ICON_RADIUS).copy()),
        ]

        self.refs = prepare_icons(icon for _, icon in self.examples)
        if any(cv.meanStdDev(img)[1].max() < 8 for img in
               [*self.prompts, self.label, *(icon for _, icon in self.examples)]):
            raise ValueError("Blank calibration region")
        if not icon_matches(patch(first, 30, 36), self.examples[0][1]):
            raise ValueError("Reference must show both folded bags clearly")

    def scene(self, frame, recognize):
        # Require matching shapes of all three counter labels, not their values.
        for x, width in ((166, 46), (316, 20), (443, 36)):
            region = np.s_[47:69, x:x+width]
            if not similar(frame[region], self.header[region], 0.96):
                return "outside"
        brightness = cv.mean(frame[37:45, 161:181])[0]
        if brightness > 120:
            if similar(frame[1135:1165, 173:390], self.label, 0.96):
                return "result"
            return "outside"
        # Both tutorial bubbles cover this patch. The first extends higher.
        if cv.mean(frame[576:585, 295:304])[0] < 195:
            return "outside"
        level = 1 if cv.mean(frame[476:485, 295:304])[0] > 195 else 2
        if not recognize((level, prompt(frame, level))):
            return "outside"
        return "fold" if level == 1 else "open"

    def observe(self, frame, recognize):
        check_size(frame)
        scene = self.scene(frame, recognize)
        if scene == "outside":
            return {"scene": scene}
        detected = {"fold": [], "open": [], "socket": [], "empty": []}
        for index in range(63):
            area = patch(frame, index, 36)
            if scene == "result" and blank(patch(frame, index, 17)):
                detected["empty"].append(index)
                continue
            blue, green, red, _ = cv.mean(area)
            if red < 145 or red - blue < 30 or green < 90:
                continue
            mask = possible(area, self.refs)
            labels = {label for keep, (label, icon) in zip(mask, self.examples)
                      if keep and icon_matches(area, icon)}
            if len(labels) > 1:
                return {"scene": "blocked"}
            if labels:
                label = labels.pop()
                if label == "fold":
                    # Yellow selection corners mean the drag has already begun.
                    yellow = cv.inRange(patch(frame, index, 40), (0, 173, 221), (59, 255, 255))
                    if cv.countNonZero(yellow) > 250:
                        return {"scene": "drag"}
                detected[label].append(index)
        return {"scene": scene, **detected}
