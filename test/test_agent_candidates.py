import unittest
from pathlib import Path
import sys
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'ops'))
from copy import deepcopy
from agent_candidates import candidates

BOX = [229, 924, 262, 96]
LABEL = ['accept', 305, 957, 109, 36, 96, 1]


def summary(flags, count, labels, *, login=False, story=False, button=True):
    layout = dict(flags=flags, words=count, labels=labels, standard=False, documents=False,
                  extra=True, spend=False, exactGoogle=login, exactStory=story)
    return dict(layouts=[layout, deepcopy(layout)], buttons=[BOX+['green']] if button else [],
                detail=[deepcopy([1, labels, False]) for i in range(2)] if button else [])


def terms():
    return summary(['terms', 'privacy', 'service', 'policy', 'accepted'], 25, [LABEL.copy()])


def simple_agree():
    t = summary(['terms', 'privacy', 'use', 'legal'], 6, [])
    a, b = t['layouts']
    a['documents'] = b['documents'] = True
    b['flags'].append('accepted')
    b['labels'] = [['agree', 305, 957, 109, 36, 96, 1]]
    b['words'] = 7
    t['detail'] = [[2, [['agree', 305, 957, 108, 36, 96, 2]], False],
                   [3, [['agree', 305, 958, 109, 35, 96, 3]], False]]
    return t


def google():
    t = summary(['connect'], 4, [['sign', 268, 957, 51, 30, 90, 4]], login=True)
    for part in t['detail']:
        part[0], part[2] = 4, True
    return t


def story():
    return summary(['play'], 3, [['tap', 254, 968, 53, 28, 93, 3],
                                 ['continue', 350, 968, 126, 28, 95, 3]], story=True, button=False)


class AgentCandidates(unittest.TestCase):
    def blocked(self, t):
        self.assertEqual(candidates(t), ('blocked', None))

    def test_positive(self):
        self.assertEqual(candidates(terms()), ('terms', BOX))
        self.assertEqual(candidates(simple_agree()), ('terms', BOX))
        self.assertEqual(candidates(google()), ('google-login', BOX))
        self.assertEqual(candidates(story()), ('story', [254, 968, 222, 28]))

    def test_passive(self):
        t = summary(['loading', 'resource'], 2, [], button=False)
        self.assertEqual(candidates(t), ('loading', None))
        t['layouts'][0]['flags'] = []
        self.assertEqual(candidates(t), ('unknown', None))
        self.assertEqual(candidates(summary([], 0, [], button=False)), ('unknown', None))

    def test_risk_either_layout(self):
        for builder in (terms, google, simple_agree, story):
            for i in (0, 1):
                for flag in ('age', 'tracking', 'purchase', 'verify', 'privacy-risk', 'data', 'settings',
                             'unknown-sensitive', 'loading', 'resource'):
                    t = builder()
                    t['layouts'][i]['flags'].append(flag)
                    self.blocked(t)
                for val in (True, None, 0, 'false'):
                    t = builder()
                    t['layouts'][i]['spend'] = val
                    self.blocked(t)

    def test_unique_consent(self):
        for field in ('terms', 'privacy', 'policy'):
            t = terms()
            t['layouts'][1]['flags'].remove(field)
            self.blocked(t)
        for flag in ('play', 'connect'):
            t = terms()
            t['layouts'][1]['flags'].append(flag)
            self.blocked(t)
        for replacement in (['agree', *LABEL[1:]], ['cancel', *LABEL[1:]], [*LABEL[:5], 60, 1],
                            ['accept', 413, *LABEL[2:]], [*LABEL[:-1], 2]):
            t = terms()
            t['layouts'][1]['labels'] = [replacement]
            self.blocked(t)
        t = terms()
        t['layouts'][1]['labels'].append(LABEL)
        self.blocked(t)
        t = terms()
        t['layouts'][0]['labels'] = []
        self.blocked(t)

    def test_two_region_passes(self):
        for index in (0, 1):
            for pair in ([1, [LABEL], True], [1, [], False],
                         [1, [['accept', 168, *LABEL[2:]]], False],
                         [1, [['agree', *LABEL[1:]]], False]):
                t = terms()
                t['detail'][index] = pair
                self.blocked(t)
        t = terms()
        t['buttons'].append([130, 780, 330, 84, 'blue'])
        t['detail'] *= 2
        self.blocked(t)
        t = terms()
        t['buttons'].append([350, 942, 115, 52, 'red'])
        self.blocked(t)
        t = terms()
        t['buttons'][0][-1] = 'grey'
        self.blocked(t)

    def test_one_sided_agree_requires_matching_documents(self):
        for key, value in [('words', 28), ('documents', False), ('flags', ['terms', 'privacy'])]:
            t = simple_agree()
            t['layouts'][0][key] = value
            self.blocked(t)
        t = simple_agree()
        t['detail'][1][2] = True
        self.blocked(t)

    def test_exact_phrase(self):
        for builder, key in ((google, 'exactGoogle'), (story, 'exactStory')):
            t = builder()
            t['layouts'][1][key] = False
            self.blocked(t)
            t = builder()
            t['layouts'][1]['words'] += 1
            self.blocked(t)
        t = story()
        t['buttons'].append([250, 967, 118, 49, 'green'])
        self.blocked(t)
        t = google()
        t['detail'][1][1] = []
        self.blocked(t)

    def test_malformed(self):
        for value in ({}, None, [], {'error': 'private-value'}, {'layouts': [None, None]}):
            self.blocked(value)
        t = terms()
        del t['layouts'][0]['spend']
        self.blocked(t)
        t = terms()
        t['buttons'][0][0] = -1
        self.blocked(t)


if __name__ == '__main__':
    unittest.main()
