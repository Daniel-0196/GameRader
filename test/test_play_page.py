import json
from pathlib import Path
import runpy
import subprocess
import sys
import unittest
from xml.etree import ElementTree as ET

SCRIPT = Path(__file__).resolve().parents[1] / 'ops' / 'play-page.py'
check = runpy.run_path(str(SCRIPT))['check']
APPS = {
    'gossip': ('Gossip Harbor: Merge & Story', 'Microfun Limited'),
    'tasty': ('Tasty Travels: Merge Game', 'Century Games PTE. LTD.'),
    'travel': ('Travel Town - Merge Adventure', 'Magmatic Games!'),
    'foodstars': ('Foodstars: Merge & Cook', 'Happibits Game'),
}
FULL = '[0,0][720,1280]'
BTN = '[36,438][684,546]'
VIEW = 'android.view.View'


def node(parent, text='', rect=FULL, cls=VIEW, click=False, desc=''):
    return ET.SubElement(parent, 'node', {
        'text': text, 'content-desc': desc, 'bounds': rect,
        'package': 'com.android.vending', 'clickable': str(click).lower(),
        'enabled': 'true', 'class': cls, 'resource-id': '',
    })


def sample(game='gossip', compose=True):
    root = ET.Element('hierarchy', rotation='0')
    app = node(root, cls='android.widget.FrameLayout')
    title, dev = APPS[game]
    node(app, title, '[180,140][675,237]')
    node(app, dev, '[180,240][600,282]', click=True)
    node(app, 'Contains ads · In-app purchases', '[180,283][610,317]')
    node(app, 'About this game', '[40,825][660,920]')
    if compose:
        install = node(app, rect=BTN, click=True)
        node(install, 'Install', '[315,474][405,505]', cls='android.widget.TextView')
        node(install, rect=BTN, cls='android.widget.Button')
    else:
        node(app, rect=BTN, cls='android.widget.Button', click=True, desc='Install')
    return root


def compact(game='gossip'):
    root = ET.Element('hierarchy', rotation='0')
    app = node(root, rect='[0,0][720,1208]', cls='android.widget.FrameLayout')
    title, dev = APPS[game]
    node(app, title, '[132,601][636,697]')
    node(app, dev, '[132,684][297,756]')
    node(app, 'Close', '[630,520][704,590]', click=True)
    node(app, 'Contains ads · In-app purchases', '[123,742][602,770]')
    node(app, '12K reviews', '[47,777][247,806]')
    install = node(app, 'Install', '[36,830][683,902]', click=True)
    node(install, 'Install', '[295,845][425,882]')
    return root


def invoke(root, game='gossip'):
    return check(game, ET.tostring(root, encoding='utf-8'))


class PlayPage(unittest.TestCase):
    def test_no_cta_diagnostics_are_redacted_and_never_a_grant(self):
        explain = runpy.run_path(str(SCRIPT))['explain']
        for text, code in [("This app won't work for your device", 'incompatible'),
                           ("Your device isn't compatible with this version", 'incompatible'),
                           ("This app isn't available in your country", 'region'),
                           ('Install on a different device', 'install-label'),
                           ('Free up storage', 'storage')]:
            root=compact('travel')
            del root[0][-1]
            node(root[0], text+' PRIVATE', '[36,830][683,902]')
            info=explain('travel', ET.tostring(root))
            self.assertIn(code, info['reasons'])
            self.assertNotIn('PRIVATE', json.dumps(info))
            self.rejected(root, game='travel')
            node(root[0], 'Sign in', '[36,920][682,1100]')
            self.assertNotIn('reasons',explain('travel', ET.tostring(root)))

    def test_post_request_hints_never_authorize_input(self):
        explain = runpy.run_path(str(SCRIPT))['explain']
        for word, outcome in [('35% of 178 MB','downloading'), ('Installing…','installing'),
                              ('Pending…','waiting'), ('Open','open'), ('Try again','retry')]:
            root = compact()
            del root[0][-1]
            node(root[0], 'Cancel', '[35,830][683,902]', click=True)
            node(root[0], word, '[35,760][683,801]')
            self.rejected(root)
            info = explain('gossip', ET.tostring(root))
            self.assertEqual(info.get('transfer'), outcome)
            self.assertNotIn(word, json.dumps(info))
            self.assertNotIn('transfer', explain('tasty', ET.tostring(root)))
            node(root[0], 'Verified by Play Protect', '[13,720][618,756]')
            flagged = explain('gossip', ET.tostring(root))
            self.assertTrue(flagged['protect'])
            self.assertIn('account', flagged['guards'])
            self.assertEqual(flagged['transfer'], outcome)
            self.rejected(root, 'blocked')
            node(root[0], 'Sign-in', '[45,801][687,896]')
            self.assertNotIn('transfer', explain('gossip', ET.tostring(root)))

    def rejected(self, root, code=None, game='gossip'):
        response = invoke(root, game)
        if response['status'] == 'blocked':
            self.assertEqual(set(response), {'status', 'detail'})
            self.assertIn(response['detail'], {'safety', 'disclosure', 'account', 'payment',
                                               'subscription', 'overlay', 'other'})
        else:
            self.assertEqual(set(response), {'status'})
        self.assertNotEqual(response['status'], 'ready')
        if code:
            self.assertEqual(response['status'], code)

    def test_compact_install_has_one_owner(self):
        for game in APPS:
            root = compact(game)
            self.assertEqual(invoke(root, game), {'status': 'ready', 'x': 359, 'y': 866})
            del root[0][-1][0]
            node(root[0], 'Install', '[36,970][683,1042]', click=True)
            self.rejected(root, 'ambiguous', game)
        for i in range(5):
            root = compact()
            del root[0][i]
            self.rejected(root)
        for label in ('Sign in', 'Agree', '$1.99', 'Start free trial', 'Cancel', 'Open'):
            root = compact()
            node(root[0], label, '[20,950][240,1020]', click=True)
            self.rejected(root, 'blocked')
        for i, key, value in ((1, 'text', 'Other'), (-1, 'enabled', 'false'),
                              (-1, 'bounds', '[36,830][683,1209]'), (-1, 'visible-to-user', 'false')):
            root = compact()
            root[0][i].set(key, value)
            self.rejected(root)
        root = compact()
        node(root[0], rect='[330,820][365,880]')
        self.rejected(root, 'obscured')
        root = compact()
        root[0][-1][0].set('clickable', 'true')
        self.rejected(root, 'ambiguous')

    def test_correct_pairs_and_shapes(self):
        for game in APPS:
            for compose in (True, False):
                root = sample(game, compose)
                self.assertEqual(invoke(root, game), {'status': 'ready', 'x': 360, 'y': 492})
                for other in APPS.keys() - {game}:
                    self.rejected(root, 'title', other)
        root = sample()
        root[0][0].set('text', 'Gossip Harbor®: Merge & Story')
        root[0][1].set('content-desc', 'Microfun Limited')
        root[0][1].set('text', '')
        root[0][2].set('text', 'In-app purchases')
        self.assertEqual(invoke(root)['status'], 'ready')

    def test_detail_metadata_only(self):
        root = sample()
        root[0].remove(root[0][3])
        self.rejected(root, 'detail')
        node(root[0], '1M+ Downloads', '[40,340][230,395]')
        self.rejected(root, 'detail')
        node(root[0], '30K reviews', '[305,338][480,395]')
        self.assertEqual(invoke(root)['status'], 'ready')
        node(root[0], 'Sponsored', '[310,80][500,115]')
        self.rejected(root, 'blocked')

    def test_wrong_or_ambiguous_identity(self):
        for i, code in [(0, 'title'), (1, 'developer')]:
            root = sample()
            n = root[0][i]
            node(root[0], n.get('text'), n.get('bounds'))
            self.rejected(root, code)
            root = sample()
            n = root[0][i]
            n.set('text', n.get('text') + ' Plus')
            self.rejected(root, code)
        root = sample()
        root[0][0].set('bounds', '[24,900][505,1020]')
        self.rejected(root, 'layout')

    def test_paid_modal_account_and_unknown_actions(self):
        for text in ['Cancel', 'Continue', 'Sign in', 'Verify your identity', 'Confirm your PIN',
                     'Payment method', 'US$4.99', '9.99', 'HKD 10', 'Free trial', 'Buy now',
                     'Choose an account', 'Set up a password', 'Update', 'Uninstall', '订阅',
                     '购买', 'Sign-in', 'Skip', 'Captcha', 'Accept', 'Allow', 'Pay', 'Open',
                     'In-app purchases · Subscribe', 'Google Play Pass']:
            root = sample()
            node(root[0], rect='[1,840][200,985]', desc=text)
            self.rejected(root, 'blocked')
        for label in ['Install anyway', 'Install on more devices', 'Install now', 'Free', '安装', '']:
            root = sample()
            root[0][4][0].set('text', label)
            self.rejected(root, 'install')
        root = sample()
        node(root[0], 'Install', '[10,840][672,950]', click=True)
        self.rejected(root, 'install')

    def test_blocked_detail_only(self):
        for tag, words in {
            'safety': ['Accept terms', 'Allow', 'Confirm', 'permission', '同意'],
            'disclosure': ['Contains ads. In-app purchases', 'Offers in-app purchases'],
            'account': ['Verify your identity', 'account private-value', '输入密码'],
            'payment': ['Buy now', '$4.99', 'In-app purchases $0.99', '付款'],
            'subscription': ['Google Play Pass', 'In-app purchases · Subscribe', 'Free trial', '订阅'],
            'other': ['Cancel', 'Sponsored', 'Try again', 'Open'],
        }.items():
            for word in words:
                for key in ('text', 'content-desc', 'hint'):
                    root = sample()
                    node(root[0], rect='[3,893][700,950]').set(key, word)
                    self.assertEqual(invoke(root), {'status': 'blocked', 'detail': tag})
        for password, tag in [('true', 'account'), ('false', 'overlay')]:
            root = sample()
            node(root[0], cls='Dialog').set('password', password)
            self.assertEqual(invoke(root), {'status': 'blocked', 'detail': tag})

    def test_diagnostics_do_not_decide_and_do_not_echo(self):
        root = sample()
        self.assertEqual(invoke(root), {'status': 'ready', 'x': 360, 'y': 492})
        modal = node(root[0], cls='BottomSheet', desc='private-value')
        for text, tag in [('Cancel', 'overlay'), ('Accept', 'safety'), ('HKD 4', 'payment'),
                          ('Subscribe', 'subscription'), ('Sign in', 'account')]:
            node(modal, text)
            self.assertEqual(invoke(root), {'status': 'blocked', 'detail': tag})
        result = subprocess.run([sys.executable, '-B', str(SCRIPT), 'gossip'],
                                input=ET.tostring(root, encoding='utf-8'), capture_output=True, check=True)
        self.assertEqual(result.stderr, b'')
        self.assertEqual(json.loads(result.stdout), {'status': 'blocked', 'detail': 'account'})

    def test_button_state(self):
        for prop, val in [('enabled', 'false'), ('clickable', 'false'), ('visible-to-user', 'false'),
                          ('long-clickable', 'true'), ('checkable', 'true'), ('scrollable', 'true'),
                          ('class', 'android.widget.RadioButton'), ('content-desc', 'More options')]:
            root = sample()
            root[0][4].set(prop, val)
            self.rejected(root, 'button')
        root = sample()
        root[0][4][0].set('clickable', 'true')
        self.rejected(root, 'button')
        root = sample()
        root[0][4][0].set('bounds', '[150,465][247,493]')
        self.rejected(root, 'layout')
        root = sample()
        root[0][4].set('bounds', '[0,282][720,1080]')
        self.rejected(root, 'layout')

    def test_overlays_and_window(self):
        for cls in ['android.app.Dialog', 'BottomSheet', 'PopupWindow', 'android.widget.EditText', 'AlertDialog']:
            root = sample()
            node(root[0], rect='[3,893][700,950]', cls=cls)
            self.rejected(root, 'blocked')
        for click in (False, True):
            root = sample()
            node(root[0], rect='[349,470][411,550]', click=click)
            self.rejected(root, 'obscured')
        root = sample()
        root[0].set('bounds', '[0,0][1080,1920]')
        self.rejected(root)
        root = sample()
        root.set('rotation', '1')
        self.rejected(root, 'window')
        root = sample()
        node(root)
        self.rejected(root, 'window')
        for tree in (lambda r:r[0], lambda r:r[0][4][0]):
            root = sample()
            tree(root).set('package', 'example.fake.store')
            self.rejected(root, 'package')

    def test_insets_are_diagnostic_only(self):
        root = sample()
        root[0].set('bounds', '[0,44][720,1184]')
        audit = runpy.run_path(str(SCRIPT))['explain']
        node(root[0], 'Install', '[30,900][300,990]', click=True)
        node(root[0], 'Sponsored')
        diagnosis = audit('gossip', ET.tostring(root))
        self.assertEqual(diagnosis['owners'], 2)
        self.assertEqual(diagnosis['flags'], ['disclosure', 'sponsored'])
        self.assertTrue(all(len(row)==9 for row in diagnosis['groups']))
        root = sample()
        root[0].set('bounds', '[0,44][720,1184]')
        node(root[0], 'Account PRIVATE')
        summary = audit('gossip', ET.tostring(root))
        self.assertEqual(summary, dict(verdict='window', window=(0,44,720,1184), titles=1,
                                      publishers=1, installs=1, hasDetails=True, guards=['account']))
        self.assertNotIn('PRIVATE', str(summary))

    def test_bad_input(self):
        for data in (b'', b'not xml', b'<!DOCTYPE hierarchy><hierarchy/>', b'\x00', b'\xff', b'x' * 1048577):
            self.assertEqual(check('travel', data), {'status': 'invalid-xml'})
        self.rejected(sample(), 'unknown-game', 'unknown')

    def test_cli_declassifies(self):
        for args, payload, expected in [
            (['gossip'], ET.tostring(sample(), encoding='utf-8'), {'status':'ready','x':360,'y':492}),
            ([], b'', {'status':'unknown-game'}),
            (['private-value'], b'private-value', {'status':'unknown-game'}),
            (['gossip'], b'private-value', {'status':'invalid-xml'}),
        ]:
            result = subprocess.run([sys.executable, '-B', str(SCRIPT), *args],
                                    input=payload, capture_output=True, check=True)
            self.assertEqual(result.stderr, b'')
            self.assertEqual(json.loads(result.stdout), expected)


if __name__ == '__main__':
    unittest.main()
