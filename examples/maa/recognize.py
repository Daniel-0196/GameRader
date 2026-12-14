"""Synthetic, offline MaaFramework template recognition on a one-row fixture."""
import sys

import numpy as np
from maa.controller import CustomController
from maa.define import LoggingLevelEnum
from maa.pipeline import JRecognitionType, JTemplateMatch
from maa.resource import Resource
from maa.tasker import Tasker


class MemoryOnly(CustomController):
    """No external transport. post_recognition consumes a supplied array."""

    def connect(self):
        return True

    def request_uuid(self):
        return "synthetic-only"

    def deny(self, *args):
        return False

    click = swipe = click_key = input_text = key_up = key_down = deny
    start_app = stop_app = touch_down = touch_move = touch_up = deny

    def screencap(self):
        return np.zeros((64, 64, 3), dtype=np.uint8)


def patterns():
    y, x = np.ogrid[-16:16, -16:16]
    return {
        key: np.where(mask[..., None], np.array(rgb, dtype=np.uint8), 24)
        for key, mask, rgb in (
            ("A", x*x+y*y < 115, [198, 137, 37]),
            ("B", abs(x)+abs(y) < 13, [218, 44, 235]),
            ("C", (abs(x)<4) | (abs(y)<4), [50, 235, 175]),
            (".", (abs(x)==14) | (abs(y)==14), [66, 66, 66]),
        )
    }


def read_tiles(frame):
    Tasker.set_stdout_level(LoggingLevelEnum.Error)
    controller = MemoryOnly()
    controller.post_connection().wait()
    resource = Resource()
    tasker = Tasker()
    if not tasker.bind(resource, controller) or not tasker.inited:
        raise RuntimeError("Maa initialization failed")

    matches = [[], [], []]
    for key, tile in patterns().items():
        name = f"tile_{key}.png"
        if not resource.override_image(name, tile):
            raise RuntimeError("Maa template load failed")
        config = JTemplateMatch(template=[name], threshold=[0.91])
        detail = tasker.post_recognition(
            JRecognitionType.TemplateMatch, config, frame
        ).wait().get()
        for item in detail.nodes[0].recognition.filtered_results:
            x, y, w, h = item.box
            if (y, w, h) == (0, 32, 32) and x in (0, 32, 64):
                matches[x // 32].append(key)
    return "".join(m[0] if len(m) == 1 else "?" for m in matches)


if __name__ == "__main__":
    layout = sys.argv[1]
    pieces = patterns()
    pieces["#"] = np.zeros((32, 32, 3), dtype=np.uint8)
    if len(layout) != 3 or not all(s in pieces for s in layout):
        raise ValueError("expected three synthetic tiles")
    print(read_tiles(np.hstack([pieces[s] for s in layout])))
