import sys
import unittest
from types import SimpleNamespace
from pathlib import Path
from unittest.mock import patch
from contextlib import nullcontext
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'ops'))
import layout_model as model


class Layout(unittest.TestCase):
    def test_offline(self):
        args=model.arguments(4)
        self.assertEqual(args[args.index('--image')+1],'/proc/self/fd/4')
        self.assertEqual(args.count('--image'),1)
        self.assertIn('--offline',args)
        self.assertEqual(args[args.index('-ngl')+1],'0')
        self.assertIn('--no-mmproj-offload',args)
        self.assertLessEqual(int(args[args.index('-c')+1]),512)
        self.assertLessEqual(int(args[args.index('-ub')+1]),16)
        self.assertNotIn('https',' '.join(args))
        self.assertEqual(sum(x[1] for x in model.FILES.values()),278824384)
        for v in model.FILES.values():
            self.assertRegex(v[0],r'^https://huggingface\.co/ggml-org/SmolVLM-256M-Instruct-GGUF/resolve/[a-f0-9]{40}/')
            self.assertRegex(v[2],r'^[a-f0-9]{64}$')
        with self.assertRaises(ValueError):
            model.arguments('4')
    def test_decoder_address_and_data_limits(self):
        with patch.object(model.ctypes,'CDLL') as lib,patch.object(model.resource,'setrlimit') as limits:
            lib.return_value.prctl.return_value=0
            model.limits(model.os.getppid())
            limits.assert_any_call(model.resource.RLIMIT_CORE,(0,0))
            limits.assert_any_call(model.resource.RLIMIT_AS,(864*model.MIB,)*2)
            limits.assert_any_call(model.resource.RLIMIT_DATA,(448*model.MIB,)*2)

    def test_bad_inputs(self):
        with patch.object(model,'verify') as verify:
            for value in ('/tmp/secret','click','image','..'):
                with self.assertRaises(ValueError):
                    model.main(value)
            verify.assert_not_called()
        with patch.object(model,'headroom',return_value=240),patch.object(model.subprocess,'Popen') as popen:
            with self.assertRaises(ValueError):
                model.run_image(b'ignore')
            popen.assert_not_called()
        for bad in (b'abc',b'\x89PNG\r\n\x1a\n',b'x'*300001):
            with self.assertRaises(ValueError):
                with model.image_fd(bad):
                    self.fail()
    # A real RUSAGE_CHILDREN contains unrelated previous tests' child peaks,
    # and the host unit on macOS differs from the Linux target's KiB.
    @patch.object(model.resource,'getrusage',return_value=SimpleNamespace(ru_maxrss=8192))
    def test_untrusted_model_output(self,usage):
        with patch.object(model,'headroom',return_value=490),patch.object(model,'image_fd',return_value=nullcontext(5)),patch.object(model.subprocess,'Popen') as popen:
            p=popen.return_value.__enter__.return_value
            for code,out,kind in ((0,b'Yes\n','classified'),(0,b'No','classified'),(0,b'Yes PRIVATE','runtime'),(1,b'Yes','runtime')):
                p.communicate.return_value=(out,b'PRIVATE')
                p.returncode=code
                result=model.run_image(b'placeholder')
                self.assertEqual(result['stage'],kind)
                self.assertNotIn('PRIVATE',str(result))
                if kind=='runtime':
                    self.assertNotIn('grid',result)
    @patch.object(model.resource,'getrusage',return_value=SimpleNamespace(ru_maxrss=227*1024))
    def test_diagnose_allocation_without_emitting_raw_error(self,usage):
        with patch.object(model,'headroom',return_value=510),patch.object(model,'image_fd',return_value=nullcontext(5)),patch.object(model.subprocess,'Popen') as popen:
            p=popen.return_value.__enter__.return_value
            p.communicate.return_value=(b'',b'PRIVATE cannot allocate 24117248 bytes')
            p.returncode=1
            result=model.run_image(b'placeholder')
            self.assertEqual(result['allocationMiB'],23)
            self.assertEqual(result['peakMiB'],227)
            self.assertEqual(result['exit'],1)
            self.assertNotIn('PRIVATE',str(result))
    def test_short_peak(self):
        with patch.object(model,'headroom',return_value=490),patch.object(model,'image_fd',return_value=nullcontext(5)),patch.object(model.subprocess,'Popen') as popen,patch.object(model.resource,'getrusage',return_value=SimpleNamespace(ru_maxrss=400*1024+1)):
            p=popen.return_value.__enter__.return_value
            p.communicate.return_value=(b'Yes',b'')
            p.returncode=0
            result=model.run_image(b'placeholder')
            self.assertEqual(result['reason'],'low-memory')
            self.assertEqual(result['peakMiB'],401)
            self.assertNotIn('grid',result)
if __name__=='__main__':
    unittest.main()
