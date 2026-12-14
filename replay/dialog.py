"""Persistent memory-only Maa worker. Keep its native OpenCV separate from cv2."""
from contextlib import contextmanager
from multiprocessing import get_context


def _serve(pipe):
    from examples.maa.recognize import MemoryOnly
    from maa.define import LoggingLevelEnum
    from maa.pipeline import JRecognitionType, JTemplateMatch
    from maa.resource import Resource
    from maa.tasker import Tasker

    Tasker.set_stdout_level(LoggingLevelEnum.Error)
    controller = MemoryOnly()
    controller.post_connection().wait()
    resource, tasker = Resource(), Tasker()
    if not tasker.bind(resource, controller) or not tasker.inited:
        raise RuntimeError("Maa initialization failed")
    prompts = []
    for i, patch in enumerate(pipe.recv()):
        name = f"prompt{i}.png"
        if not resource.override_image(name, patch):
            raise RuntimeError("Maa template load failed")
        prompts.append(JTemplateMatch(template=[name], threshold=[0.965]))
    pipe.send(True)
    while (patches := pipe.recv()) is not None:
        level, patch = patches
        task = tasker.post_recognition(JRecognitionType.TemplateMatch, prompts[level-1], patch)
        detail = task.wait().get()
        if not detail or len(detail.nodes) != 1:
            raise RuntimeError("Maa recognition failed")
        hit = bool(detail.nodes[0].recognition.filtered_results)
        tasker.clear_cache()
        pipe.send(hit)


@contextmanager
def recognizer(templates):
    ctx = get_context("spawn")
    parent, child = ctx.Pipe()
    worker = ctx.Process(target=_serve, args=(child,), daemon=True)
    worker.start()
    child.close()

    def request(patches):
        parent.send(patches)
        if not parent.poll(10):
            raise TimeoutError("Maa recognition timeout")
        return parent.recv()

    try:
        if request(templates) is not True:
            raise RuntimeError("Maa startup failed")
        yield request
        parent.send(None)
    finally:
        parent.close()
        worker.join(2)
        if worker.is_alive():
            worker.terminate()
            worker.join()
