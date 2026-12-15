"""Offline contract tests. All clip descriptors and OpenCV calls are doubles."""
import hashlib
import importlib.util
import os
from pathlib import Path
import stat
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, call, patch


spec = importlib.util.spec_from_file_location('layout_fixture', Path(__file__).resolve().parents[1]/'ops'/'layout_fixture.py')
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)


def pixels(shape=(1280, 720, 3)):
    return SimpleNamespace(shape=shape, dtype=SimpleNamespace(name='uint8'), fill=Mock())


class LayoutFixture(unittest.TestCase):
    def setUp(self):
        self.os = SimpleNamespace(**vars(os))
        for method in ('open', 'close', 'read', 'lseek', 'dup', 'dup2', 'fstat'):
            setattr(self.os, method, Mock())
        self.os.open.side_effect = [10, 11]
        self.folder = SimpleNamespace(st_mode=stat.S_IFDIR | 0o700, st_uid=os.geteuid())
        self.content = b'synthetic non-media bytes'
        self.file = SimpleNamespace(st_mode=stat.S_IFREG | 0o600, st_uid=os.geteuid(), st_nlink=1,
                                    st_dev=1, st_ino=2, st_mtime_ns=3, st_ctime_ns=4, st_size=len(self.content))
        self.os.fstat.side_effect = {10: self.folder, 11: self.file}.__getitem__
        self.os.read.side_effect = [self.content[:6], self.content[6:]]
        self.cv = Mock(CAP_PROP_FRAME_COUNT=1, CAP_PROP_POS_MSEC=2, CAP_FFMPEG=3, INTER_AREA=4)
        self.cap = self.cv.VideoCapture.return_value
        self.cap.isOpened.return_value = True
        self.token = SimpleNamespace(nbytes=8, fill=Mock())
        self.cv.imencode.return_value = True, self.token
        self.cv.resize.return_value = pixels((384, 216, 3))
        for change in (patch.object(fixture, 'os', self.os), patch.dict(sys.modules, cv2=self.cv)):
            change.start()
            self.addCleanup(change.stop)

    def feed(self, kind, times):
        name, _, count, start, end = fixture.CLIPS[kind]
        digest = hashlib.sha256(self.content).hexdigest()
        replacement = patch.dict(fixture.CLIPS, {kind: (name, digest, count, start, end)})
        replacement.start()
        self.addCleanup(replacement.stop)
        self.cap.get.side_effect = [count, *times]
        self.frames = [pixels() for _ in times]
        self.cap.read.side_effect = [(True, frame) for frame in self.frames] + [(False, None)]

    def test_fixed_board_sample(self):
        self.feed('board', [0, 5199.9, 5201])
        self.assertIs(fixture.extract(['board']), self.token)
        self.assertEqual(self.os.open.call_args_list[0].args[0], 'recording')
        self.assertEqual(self.os.open.call_args.args[0], 'guide1.mp4')
        self.assertEqual(self.os.open.call_args.kwargs['dir_fd'], 10)
        for request in self.os.open.call_args_list:
            self.assertTrue(request.args[1] & os.O_NOFOLLOW)
        self.cv.VideoCapture.assert_called_once_with('/proc/self/fd/11', self.cv.CAP_FFMPEG)
        self.cv.resize.assert_called_once_with(self.frames[-1], (216, 384), interpolation=self.cv.INTER_AREA)
        self.cv.imencode.assert_called_once_with('.png', self.cv.resize.return_value)
        for frame in self.frames:
            frame.fill.assert_called_once_with(0)
        self.cap.release.assert_called_once()
        self.assertEqual(self.os.close.call_args_list, [call(11), call(10)])

    def test_fixed_opening_sample(self):
        self.feed('story', [0, 499, 510])
        self.assertIs(fixture.extract(['story']), self.token)
        self.assertEqual(self.os.open.call_args.args[0], 'pilot.mp4')
        self.assertIs(self.cv.resize.call_args.args[0], self.frames[-1])

    def test_no_paths_or_time_overrides(self):
        for args in ([], ['pilot'], ['../recording/pilot.mp4'], ['board', '0']):
            with self.assertRaises(ValueError):
                fixture.extract(args)
        self.os.open.assert_not_called()

    def test_wrong_digest_stops_before_decode(self):
        with self.assertRaises(ValueError):
            fixture.extract(['board'])
        self.cv.VideoCapture.assert_not_called()

    def test_reject_untrusted_directory(self):
        self.folder.st_mode |= 0o010
        with self.assertRaises(ValueError):
            fixture.extract(['story'])
        self.assertEqual(self.os.open.call_count, 1)
        self.os.read.assert_not_called()

    def test_reject_foreign_owner(self):
        self.folder.st_uid += 1
        with self.assertRaises(ValueError):
            fixture.extract(['story'])
        self.os.read.assert_not_called()

    def test_reject_nonprivate_or_nonregular_file(self):
        for key, value in [('st_mode', stat.S_IFREG | 0o640), ('st_mode', stat.S_IFIFO | 0o600),
                           ('st_uid', self.file.st_uid + 1), ('st_nlink', 2), ('st_size', 13 * 1024**2)]:
            with self.subTest(key=key, value=value), patch.object(self.file, key, value):
                self.os.open.side_effect = [10, 11]
                with self.assertRaises(ValueError):
                    fixture.extract(['board'])
        self.os.read.assert_not_called()

    def test_reject_changed_source(self):
        self.feed('story', [520])
        self.cap.release.side_effect = lambda: setattr(self.file, 'st_ctime_ns', 5)
        with self.assertRaises(ValueError):
            fixture.extract(['story'])

    def test_invalid_geometry_cannot_reach_encoder(self):
        self.feed('board', [5200])
        self.frames[0].shape = (720, 1280, 3)
        with self.assertRaises(ValueError):
            fixture.extract(['board'])
        self.cap.release.assert_called_once()
        self.cv.imencode.assert_not_called()

    def test_reject_missing_or_nonmonotonic_time(self):
        for times in ([10, 9], [0, 0], [float('nan')], [5800], [400]):
            self.cap.get.side_effect = [121, *times]
            self.cap.read.side_effect = [(True, pixels()) for _ in times] + [(False, None)]
            with self.assertRaises(ValueError):
                fixture.decode(self.cv, 'fake', 121, 5200, 5750)
        self.cv.imencode.assert_not_called()

    def test_stdout_only_when_piped(self):
        stream = Mock()
        stream.fileno.return_value = 1
        stream.buffer.write.return_value = self.token.nbytes
        self.os.dup.return_value = 12
        self.os.fstat.side_effect = [SimpleNamespace(st_mode=stat.S_IFREG),
                                     SimpleNamespace(st_mode=stat.S_IFIFO)]
        with patch.object(fixture, 'sys', SimpleNamespace(stdout=stream)), \
                patch.object(fixture, 'extract', return_value=self.token) as extract:
            self.assertEqual(fixture.main(['board']), 1)
            extract.assert_not_called()
            stream.buffer.write.assert_not_called()
            self.assertEqual(fixture.main(['story']), 0)
        stream.buffer.write.assert_called_once_with(self.token)
        stream.buffer.flush.assert_called_once()
        self.token.fill.assert_called_once_with(0)


if __name__ == '__main__':
    unittest.main()
