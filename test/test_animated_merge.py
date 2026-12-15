import unittest
import sys
from pathlib import Path
from unittest.mock import patch
import numpy as np
import cv2 as cv

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'ops'))
import animated_merge as m


def words():
    return [dict(tags=['merge', 'make', 'item'], words=7, good=6, conf=n) for n in (72, 26, 47)]


GRID = [45, 338, 900, 7, 5]
A, B = (270, 743), (360, 743)


def scene():
    image = np.full((1280, 720, 3), 38, dtype=np.uint8)
    for x, y in (A, B):
        cv.rectangle(image,(x-40,y-40),(x+40,y+40),(157,209,249),-1)
        cv.circle(image,(x,y),21,(27,78,251),-1)
        cv.circle(image,(x-6,y+4),5,(77,145,191),-1)
    image[885:1021,181:680] = 255
    return image


def movie(image, sign=1):
    points = list(range(0,91,6))
    if sign < 0:
        points.reverse()
    for _ in range(3):
        for offset in points:
            f = image.copy()
            x, y = A[0]+offset+8, A[1]+4
            cv.rectangle(f,(x,y),(x+74,y+78),(245,245,245),-1)
            yield f
        yield from [image]*6


class Motion(unittest.TestCase):
    def test_tutorial_consensus_rejects_other_actions_and_bad_ocr(self):
        self.assertTrue(m.tutorial(words()))
        for tag in ('order','tap','cost','guard','generator','continue'):
            rows = words()
            for p in rows:
                p['tags'].append(tag)
            self.assertFalse(m.tutorial(rows))
        for patch_ in ({'words':8}, {'good':3}, {'conf':40}, {'tags':['merge']}):
            rows = words()
            rows[0].update(patch_)
            self.assertFalse(m.tutorial(rows))

    def test_motion_needs_repetition_and_consistency(self):
        stroke = list(range(0,91,9))
        for xs in ([1]*45, stroke, stroke+stroke[::-1], stroke+[None]*7+stroke[::-1],
                   [50,57,58,60,60,65,70,None]*5):
            self.assertEqual(m.path_summary(xs,90)[0],0)
        for sign in (-1,1):
            xs = [228+sign*v for v in stroke]
            self.assertEqual(m.path_summary((xs+[None]*4)*3,90)[0],sign)

    def test_inferred_pair_in_both_directions_and_stable_frames(self):
        base = scene()
        for sign in (-1,1):
            with patch.object(m, 'geometry', return_value=GRID):
                info = m.inspect([base]*6, b'clip', lambda *_: words(), lambda _: movie(base,sign))
            self.assertEqual(info['stage'],'tracked',info)
            self.assertEqual(info['pair'],[5,3,5,4])
            self.assertEqual(info['steady'],list(range(6)))
            self.assertEqual(info['identical'],6)
            self.assertEqual(info['motion']['direction'],sign)
            self.assertEqual(info['motion']['clear'],18)
            self.assertEqual(len(info['motion']['votes']),3)

    def test_animation_and_ambiguity_cannot_masquerade_as_exact_matches(self):
        base = scene()
        def run(frames,video=b'clip'):
            with patch.object(m, 'geometry', return_value=GRID):
                return m.inspect(frames, video, lambda *_: words(), lambda _: movie(base))
        self.assertEqual(run([base]*6,None)['stage'],'video')
        changed = [base.copy() for _ in range(6)]
        for i,f in enumerate(changed):
            f[50,55]=i
        self.assertEqual(run(changed)['stage'],'animation')
        changed[-1][950,392]=0
        self.assertEqual(run(changed)['stage'],'prompt-changed')
        ambiguous = base.copy()
        ambiguous[522:603,230:401] = base[703:784,230:401]
        self.assertGreater(run([ambiguous]*6)['candidates'],1)
        self.assertEqual(run([ambiguous]*6)['stage'],'pair')

    def test_irrelevant_changes_and_weak_evidence(self):
        base = scene()
        def change():
            for frame in movie(base):
                f=frame.copy()
                f[:100,:]=255
                yield f
        with patch.object(m,'geometry',return_value=GRID):
            r = m.inspect([base]*6,b'clip',lambda *_: words(),lambda _:change())
            self.assertEqual(r['stage'],'motion')
            self.assertGreater(r['motion']['outside'],120)
            self.assertEqual(m.inspect([base]*6,b'clip',lambda *_:[])['stage'],'prompt')
            self.assertEqual(m.inspect([base]*6,b'invalid',lambda *_:words())['stage'],'decoder')
        for changes in ({'labels':['pay']},{'spend':True},{'flags':['privacy']},{'words':0},{'mergeCue':'same'}):
            sample={'labels':[], 'flags':[], 'spend':False, 'words':7, 'mergeCue':'none', **changes}
            with patch.object(m,'ocr',return_value=sample):
                self.assertFalse(m.unguarded(b'frame'))

import still_check as still


class ClearBatch(unittest.TestCase):
    def test_one_clear_frame_reports_obstruction_without_a_comparison(self):
        frame=scene()
        def inspect(*_):
            return {'stage':'animation','grid':GRID,'pair':[5,3,5,4],
                    'steady':[5],'identical':1,'drift':[0]*18}
        result=still.clear_match([frame]*18,b'movie',list(range(18)),inspect,pulse=True)
        self.assertEqual(result['stage'],'animation')
        self.assertEqual(len(result['score']),1)
        self.assertNotIn('near',result)
        self.assertNotIn('indices',result)

    def test_raw_equality_and_repeated_strokes_are_independent(self):
        base=scene()
        frames=[base]*18
        def inspect(data,video):
            return m.inspect(data,video,lambda *_:words(),lambda _:movie(base))
        with patch.object(m, 'geometry', return_value=GRID), patch.object(still,'bubble',return_value=words()):
            r=still.clear_match(frames,b'movie',list(range(18)),inspect)
            self.assertEqual(r['stage'],'encoding')
            hashes=[str(i%5) for i in range(18)]
            v=still.clear_match(frames,b'movie',hashes,inspect)
            self.assertEqual(v['stage'],'ready',v)
            self.assertEqual(v['near'],[0]*6)
            self.assertEqual(v['box'],[*A,*B])
            self.assertEqual(v['profiles'][0],v['profiles'][1])
            i,j=v['indices']
            self.assertLess(i,j)
            self.assertEqual(hashes[i],hashes[j])
            def conflict(*args):
                r=inspect(*args)
                r['motion']['votes'][0][2]+=25
                return r
            self.assertEqual(still.clear_match(frames,b'movie',hashes,conflict)['stage'],'conflict')
            altered=base.copy()
            altered[20:130,4:120]=150
            raw=inspect(frames,b'movie')
            self.assertEqual(still.clear_match([altered]+frames[1:],b'movie',hashes,lambda *_:raw)['stage'],'outside')

    def test_only_one_sandwiched_fading_pointer_can_be_omitted(self):
        frames=[scene() for _ in range(6)]
        for i,f in enumerate(frames):
            f[93:228,100:176]=42+i
        options=list(range(6))
        test=lambda:still.clear_samples(frames,options,A,B)
        self.assertEqual(test(),options)
        frames[2][740:856,354:460]=cv.add(frames[2][740:856,354:460],(5,5,5))
        self.assertEqual(test(),[0,1,3,4,5])
        frames[2][1002,528,0]=0
        self.assertEqual(test(),options)
        frames[2][1002,528,0]=255
        frames[3]=frames[2].copy()
        self.assertEqual(test(),options)
        frames[3]=frames[4].copy()
        frames[2][782,358,0]=0
        self.assertEqual(test(),options)
        frames[0],frames[2]=frames[2],frames[0]
        self.assertEqual(test(),options)

    def test_boundary_residual_needs_same_batch_signed_pointer_support(self):
        original=scene()
        stroke=list(movie(original))[15]
        self.assertIsNotNone(m.pointer(stroke,A,B))
        candidates=[0,4,6,10,13,15,17]
        frames=[original.copy() for _ in range(18)]
        frames[17]=cv.addWeighted(original,.96,stroke,.04,0)
        def check():
            return still.clear_samples(frames,candidates,A,B)
        self.assertEqual(check(),candidates)
        frames[2]=stroke
        self.assertEqual(check(),candidates[:-1])
        frames[0]=cv.addWeighted(original,.97,stroke,.03,0)
        self.assertEqual(check(),candidates[1:-1])
        frames[0]=original
        frames[17][520,215,0]+=1
        self.assertEqual(check(),candidates)
        frames[17]=cv.addWeighted(original,1.04,stroke,-.04,0)
        self.assertEqual(check(),candidates)
        frames[17]=cv.addWeighted(original,.96,stroke,.04,0)
        frames[2]=list(movie(original))[2]
        self.assertEqual(check(),candidates)

    def test_post_is_conservative_about_animations_and_disappearing_targets(self):
        orig=scene()
        prior={'grid':GRID,'pair':[5,3,5,4],'direction':1,
               'profiles':[still.signature(orig,point) for point in (A,B)]}
        empty=orig.copy()
        empty[703:784,230:311]=(150,155,160)
        after=empty.copy()
        cv.circle(after,B,21,(230,85,12),-1)
        with patch.object(m,'geometry',return_value=GRID):
            self.assertEqual(still.post_view(prior,[orig]*6)['stage'],'same-pair')
            self.assertEqual(still.post_view(prior,[empty]*6)['stage'],'uncertain')
            self.assertEqual(still.post_view(prior,[after])['stage'],'obscured')
            self.assertEqual(still.post_view(prior,[after]*6)['stage'],'source-clear-target-changed')
            self.assertEqual(still.post_view(prior,[after]*6)['frame'],5)
            self.assertNotIn('frame',still.post_view(prior,[after]))
            self.assertEqual(still.post_view(prior,[after,orig,after])['stage'],'uncertain')
            self.assertEqual(still.post_view({**prior,'direction':-1},[after]*6)['stage'],'uncertain')
            with patch.object(m,'pointer',return_value=(300,740)):
                self.assertTrue(still.post_view(prior,[after]*6)['pointerOnly'])
                self.assertFalse(still.post_view(prior,[after]*5)['pointerOnly'])
            with patch.object(m,'pointer',side_effect=[(300,740)]*5+[None]):
                self.assertFalse(still.post_view(prior,[after]*6)['pointerOnly'])
        with patch.object(m,'geometry',return_value=[]):
            self.assertEqual(still.post_view(prior,[after]*6)['stage'],'obscured')
            self.assertFalse(still.post_view(prior,[after]*6)['pointerOnly'])

    def test_motion_bands_keep_the_board_and_hud_separate(self):
        orig = scene()
        changed = orig.copy()
        changed[38:42,500:511]+=1
        changed[930:938,60:68]-=14
        rect = [181,885,499,136]
        survey=still.zones([orig,changed],GRID,A,B,rect)
        self.assertEqual(survey['regions'],[44,0,0,0,64,0])
        self.assertEqual(survey['bounds'][2],[60,930,8,8,64])
        self.assertEqual(survey['parts'][0],[60,930,8,8,64,14])
        self.assertEqual(survey['bounds'][3],[0,0,0,0,0])
        changed[736:741,265:282]+=1
        self.assertEqual(still.zones([orig,changed],GRID,A,B,rect)['regions'][2],85)
        self.assertFalse(still.zones([orig,orig],GRID,A,B,rect)['parts'])

    def test_pulse_checks_ocr_buttons_hud_brightness_and_only_one_component(self):
        frames=[scene() for _ in range(18)]
        for k,f in enumerate(frames):
            crop=f[92:237,91:204]
            crop[::2]=42+k*2
        sharp=[0,5,9,17]
        check=lambda *args:still.pulse_test(frames,sharp,*args)[0]
        nobody=lambda _:False
        empty=lambda _:[]
        self.assertTrue(check(nobody,empty))
        self.assertFalse(check(lambda _:True,empty))
        self.assertFalse(check(nobody,lambda _:[[130,147,200,51,'red']]))
        def inspect(data,video):
            return m.inspect(data,video,lambda *_:words(),lambda _:movie(data[0]))
        def verify(fs,slots):
            return still.pulse_test(fs,slots,nobody,empty)
        with patch.object(m,'geometry',return_value=GRID), patch.object(still,'bubble',return_value=words()):
            # The motion classifier is assessed separately; use the observed
            # compressed video drift for the dim background.
            def recorded(*args):
                raw=inspect(*args)
                raw['motion']['outside']=1
                raw['stage']='animation'
                return raw
            r=still.clear_match(frames,b'movie',list(range(18)),recorded,pulse=True,verify=verify)
            self.assertEqual(r['stage'],'ready',r)
            self.assertEqual(r['pulse'][-2:],[0,0])
            frames[3][8,23]=39
            self.assertEqual(still.clear_match(frames,b'movie',list(range(18)),recorded,pulse=True,verify=verify)['stage'],'animation')
        frames[4][108,130]=225
        self.assertFalse(check(nobody,empty))

    def test_probe_distinguishes_static_labels_from_moving_pixels(self):
        frames=[scene() for _ in range(18)]
        for k,f in enumerate(frames):
            f[101:111,99:109]=41+k
        def read(f,extra):
            if extra:
                yield [26,3,54,60,60,9,9]
            else:
                yield [6,4,48,11,11,10,10]
        p=still.decoration_survey(frames,read)
        self.assertEqual(p['total'],6)
        self.assertEqual([r[-1] for r in p['hits']],[100,0]*3)
        self.assertEqual(p['withheld'][0],[300,1])
        self.assertEqual(p['withheld'][3],[0,0])

    def test_digit_and_repeated_readings_outrank_animated_background(self):
        frames=[None]*3
        motion=np.ones((150,120),dtype=bool)
        def test(result,moving=motion):
            return still.stable_text(frames,[0,1,2],moving,lambda *args:result.pop(0) if result else [])
        weak=[6,3,48,30,60,10,10,'5']
        for word,kind,conf in [('pay',1,8),('23',2,5),('9',3,92),('watch',4,48),('button',4,85)]:
            self.assertTrue(test([[[11,kind,conf,40,20,15,10,word]]]))
        self.assertTrue(test([[weak],[weak]]))
        local=[11,4,47,33,78,19,10,'abc']
        self.assertTrue(test([[local],[],[local]]))
        self.assertFalse(test([[local],[],[local]],np.zeros_like(motion)))
        self.assertFalse(test([[weak],[],[local]]))
        self.assertTrue(test([[[6,1,10,42,9,25,12,'sale']]],np.zeros_like(motion)))

    def test_only_fixed_numeric_edge_counters_can_be_locked(self):
        moving=np.zeros((150,120),dtype=bool)
        def check(hit):
            anchors=[]
            v=still.stable_text([None],[0],moving,lambda *_:[hit],anchors=anchors)
            return v,anchors
        number=[11,3,71,103,122,17,20,'5']
        self.assertEqual(check(number),(False,[[103,122,17,20]]))
        for hit in ([11,1,3,103,122,17,20,'$5'],[26,2,78,92,120,28,24,'123'],
                    [6,3,84,103,122,17,20,'5s'],[6,3,71,100,122,17,20,'5'],
                    [6,2,5,90,83,30,20,'13'],[6,2,85,98,124,22,20,'1:03']):
            self.assertEqual(check(hit),(True,[]))
        moving[128,107]=True
        self.assertEqual(check(number),(True,[]))

    def test_only_identically_registered_static_readings_can_corroborate_a_counter(self):
        moving=np.zeros((150,120),dtype=bool)
        def check(a,b,offset=0):
            anchors=[]
            def read(frame,extra,_):
                if not extra:
                    yield [11,3,73,103,122+frame*offset,17,20,(a,b)[frame]]
            return still.stable_text([0,1],[0,1],moving,read,anchors=anchors),anchors
        self.assertEqual(check('4','(4)'),(False,[[103,122,17,20]]))
        self.assertTrue(check('4','(4)',1)[0])
        self.assertTrue(check('(4)','(4)')[0])
        for bad in ['4m','4s','4h','4x','x4','+4','4:2','-4','$4','4.5','pay4']:
            self.assertTrue(check('4',bad)[0],bad)
        moving[131,113]=True
        self.assertTrue(check('4','(4)')[0])

    def test_new_context_never_overrules_a_purchase_or_unstable_counter(self):
        frames=[np.zeros((300,281,3),np.uint8) for _ in range(18)]
        moving=np.zeros((150,120),bool)
        anchors=[[103,122,17,20]]
        readings=[(0,[11,3,91,103,122,17,20,'4']),(3,[11,3,91,103,122,17,20,'4'])]
        hit=[3,31,3,90,109,122,11,20,0]
        def check(symbol='(4)',wide=(),signal=hit,source=readings):
            records=source+[(17,[*signal[1:8],symbol])]
            return still.contextual_counter(frames,[0,3,17],moving,[signal],records,
                anchors.copy(),read=lambda *args,**kw:list(wide))
        self.assertEqual(check(),0)
        self.assertNotEqual(check(source=readings[:1]),0)
        for value in ('(9)','2s','+4','-4','$4','4:15','4.3','4m','age4','4%','4/9','25','x4'):
            self.assertNotEqual(check(value),0,value)
        self.assertNotEqual(check(wide=[[6,1,2,40,20,17,20,'$']]),0)
        self.assertNotEqual(check(wide=[[6,2,40,24,30,40,22,'12']]),0)
        moving[134,112]=True
        self.assertNotEqual(check(),0)

    def test_dark_block_art_requires_recurring_pose_and_no_second_numeric_detection(self):
        frames=[np.zeros((300,281,3),np.uint8) for _ in range(18)]
        moving=np.zeros((150,120),bool)
        moving[30:71,12:100]=True
        one=(0,[6,2,38,12,30,86,39,'12'])
        hit=[2,6,2,38,12,30,86,39,3208]
        tagged=[(k,[11,3,94,103,122,17,20,'4']) for k in (0,8)]
        def outcome(source,signals,wide=()):
            return still.contextual_counter(frames,[0,8,17],moving,signals,source,
                [[103,122,17,20]],read=lambda *args,**kw:list(wide))
        self.assertEqual(outcome(tagged+[one],[hit]),0)
        self.assertNotEqual(outcome([one],[hit]),0)
        self.assertNotEqual(outcome(tagged+[one,one],[hit,hit]),0)
        self.assertNotEqual(outcome(tagged+[one],[hit],[[11,3,53,33,33,18,30,'1']]),0)
        self.assertNotEqual(outcome(tagged+[one],[[*hit[:3],90,*hit[4:]]]),0)
        frames[8].fill(15)
        frames[17].fill(25)
        self.assertNotEqual(outcome(tagged+[one],[hit]),0)

    def test_grid_consensus_must_cover_both_temporal_ends(self):
        frames=[scene()]*18
        wrong=[45,378,900,7,5]
        with patch.object(m,'geometry',side_effect=[[],GRID,GRID,[],GRID,GRID]):
            self.assertEqual(m.inspect(frames,None,lambda *_:words())['stage'],'video')
        for answer in ([GRID,wrong], [[],GRID,[],[],GRID,GRID], [[],GRID,GRID,wrong,GRID,GRID]):
            with patch.object(m,'geometry',side_effect=answer):
                self.assertEqual(m.inspect(frames,None,lambda *_:words())['stage'],'grid')

    def test_short_video_lattice_requires_three_fits_and_agreement_across_both_ends(self):
        frames=[scene()]*6
        def trial(replies):
            with patch.object(m,'geometry',side_effect=replies):
                return m.inspect(frames,None,lambda *_:words())
        r=trial([[],[],GRID,[],GRID,GRID])
        self.assertEqual(r['stage'],'video')
        self.assertEqual(r['lattice'],[1,2,0])
        self.assertEqual(trial([[],[],GRID,[],[],GRID])['stage'],'grid')
        self.assertEqual(trial([GRID,[],GRID,GRID,[],[]])['stage'],'grid')
        conflict=trial([[],GRID,GRID,[45,400,900,7,5],GRID,GRID])
        self.assertEqual(conflict['lattice'],[2,3,1])
        self.assertEqual(conflict['stage'],'grid')

    def test_explanation_provides_categories_not_words(self):
        def read(f,extra,include):
            if not extra:
                yield [6,4,55,4,78,40,19,'example']
                yield [6,1,2,12,46,11,22,'buy']
        reasons=[]
        self.assertTrue(still.stable_text([None]*3,[0,1,2],np.ones((150,120),bool),read,reasons))
        self.assertEqual(set(r[0] for r in reasons),{1,7})
        self.assertTrue(all(isinstance(n,int) for r in reasons for n in r))

    def test_context_preserves_overlapping_symbols_and_ignores_remote_words(self):
        f=scene()
        # Scaled ROI starts at (64,66); only real overlap with (88,90)-(208,240) counts.
        tsv=b'head\n5\t1\t1\t1\t1\t1\t370\t120\t103\t42\t30\t$\n5\t1\t1\t1\t2\t1\t3\t3\t20\t20\t90\tbuy\n'
        with patch.object(still.subprocess,'run') as cmd:
            cmd.return_value.stdout=tsv
            hits=list(still.readings(f))
        self.assertEqual(len(hits),2)
        self.assertEqual(hits[0],[11,1,30,99,16,21,14])
        self.assertEqual(hits[1][0],6)

class TutorialSpotlight(unittest.TestCase):
    def setUp(self):
        frame=np.full((1280,720,3),42,np.uint8)
        cv.circle(frame,(315,743),118,(183,203,196),-1)
        self.frames=[frame.copy() for _ in range(18)]
        self.sharp=[0,4,10,17]
        self.moving=np.zeros((150,120),bool)
        self.reasons=[[3,11,3,70,103,122,17,20,0],[3,31,3,96,109,122,11,20,0]]
        self.hits=[(0,[11,3,70,103,122,17,20,'(4)']),(17,[31,3,96,109,122,11,20,'4)'])]
    def proof(self,wide=(),pair=None):
        anchors=[]
        pair=[((5,3),(5,4),A,B,[])] if pair is None else pair
        with patch.object(m,'geometry',return_value=GRID),patch.object(m,'locate',return_value=pair):
            result=still.protected_background(self.frames,self.sharp,self.moving,self.reasons,self.hits,anchors,
                read=lambda *args,**kw:wide)
        return result,anchors

    def test_highlight_requires_unique_pair_dim_surround_and_static_clipped_glyphs(self):
        self.assertEqual(self.proof(),([5,3,5,4,96,42],[[103,122,17,20],[109,122,11,20]]))
        self.assertEqual(self.proof(pair=[]),(5,[]))
        self.frames[10][500,620]=200
        self.assertEqual(self.proof(),(6,[]))
        self.frames[10][500,620]=42
        self.frames[8][225,200]=41
        self.assertEqual(self.proof(),(4,[]))
        self.frames[8][225,200]=42
        self.moving[125,110]=True
        self.assertEqual(self.proof(),(3,[]))

    def test_diagnosis_redacts_token_and_never_marks_a_spend_as_clear(self):
        self.hits.append((17,[11,1,66,26,25,21,18,'$1234']))
        report={}
        r=still.protected_background(self.frames,self.sharp,self.moving,self.reasons,self.hits,[],report=report)
        self.assertEqual(r,3)
        self.assertEqual(report,{'blockedRead':[11,1,66,26,25,21,18,0,1]})

    def test_exact_protected_counter_survives_a_second_clipped_read(self):
        anchor=[90,122,30,20]
        def trial(token,anchors):
            hit=[11,2,0,*anchor,token]
            with patch.object(m,'geometry',return_value=GRID),patch.object(m,'locate',return_value=[((5,3),(5,4),A,B,[])]):
                return still.protected_background(self.frames,self.sharp,self.moving,self.reasons,self.hits+[(4,hit)],
                    list(anchors),read=lambda *_,**kw:[hit])
        self.assertEqual(trial('14',[anchor]),[5,3,5,4,96,42])
        self.assertEqual(trial('14',[]),3)
        self.assertEqual(trial('14',[[92,122,28,20]]),3)
        for word in ['+14','14%','14:00','1.4','$14','14s','14x','214']:
            self.assertEqual(trial(word,[anchor]),3)
        self.frames[6][218,182]=38
        self.assertEqual(trial('14',[anchor]),4)
        self.moving[125,93]=True
        self.assertEqual(trial('14',[anchor]),3)

    def test_inactive_area_requires_a_sealed_counter_and_real_spotlight(self):
        moving=self.moving
        moving[110:140,65:86]=True
        anchor=[109,122,11,20]
        fixed=[31,3,96,*anchor,'4)']
        grouped=[6,2,45,65,110,55,38,'14']
        counters=[(0,fixed),(10,grouped),(17,fixed)]
        def trial(hits=counters,wide=()):
            anchors=[]
            with patch.object(m,'geometry',return_value=GRID),patch.object(m,'locate',return_value=[((5,3),(5,4),A,B,[])]):
                status=still.inactive_layer(self.frames,self.sharp,moving,hits,anchors,read=lambda *_,**kw:wide)
            return status,anchors
        self.assertEqual(trial(),([5,3,5,4,96,42],[anchor]))
        self.assertEqual(trial(counters[:2]),(4,[]))
        for word in ['$14','pay','claim','tap','14.99','1:28','-10','energy','14%','sign','privacy','accept','data','purchase']:
            bad=grouped[:-1]+[word]
            self.assertEqual(trial(counters+[(0,bad)]),(3,[]))
            self.assertEqual(trial(wide=[bad]),(7,[]))
        self.frames[3][206,164]=69
        self.assertEqual(trial(),(2,[]))
        self.frames[3][206,164]=42
        self.frames[4][507,301]=170
        self.assertEqual(trial(),(6,[]))
        self.frames[4][507,301]=42
        self.frames[2][217,200]=40
        self.assertEqual(trial(),(4,[]))

    def test_only_immobile_repeated_plus_badge_with_no_wider_warnings(self):
        pin=[31,3,96,109,122,11,20,'+4']
        records=[(0,pin),(10,pin),(17,[11,3,70,103,122,17,20,'+4'])]
        def status(hits=records,wide=()):
            with patch.object(m,'geometry',return_value=GRID),patch.object(m,'locate',return_value=[((5,3),(5,4),A,B,[])]):
                return still.inactive_layer(self.frames,self.sharp,self.moving,hits,[],read=lambda *_,**kwargs:wide)
        self.assertEqual(status(),[5,3,5,4,96,42])
        self.assertEqual(status(records[:1]),4)
        for text in ['-4','+$4','+4s','+4%','1.25','+2','+4/tap','pay','+04:11','+4.88','claim']:
            self.assertEqual(status(records+[(17,pin[:-1]+[text])]),3)
        for word in ['+4','-4','buy','1.99','energy','pay','+2.4','@example']:
            self.assertEqual(status(wide=[pin[:-1]+[word]]),7)
        self.moving[127,112]=True
        self.assertEqual(status(),4)

    def test_matching_dim_glyph_with_two_segmentation_widths(self):
        pin=[31,3,96,109,122,11,20,'+4)']
        edge=[11,3,70,103,122,17,20,'(+4).']
        records=[(0,pin),(10,pin),(17,edge)]
        def status(hits):
            report={}
            anchors=[]
            with patch.object(m,'geometry',return_value=GRID),patch.object(m,'locate',return_value=[((5,3),(5,4),A,B,[])]):
                stage=still.inactive_layer(self.frames,self.sharp,self.moving,hits,anchors,
                        read=lambda *_,**kwargs:[],report=report)
            return stage,anchors,report
        self.assertEqual(status(records),([5,3,5,4,96,42],[[109,122,11,20],[103,122,17,20]],{'rings':[96,24,42,0]}))
        conflict=(0,pin[:-1]+['+9'])
        self.assertEqual(status(records+[conflict]),(3,[],{'badgeHold':8}))
        for token in ('+34.99','+2s','+4x','+1:30','@+2','+4%','+14 USD','-4','+12/20','+1 pay','+4gems'):
            held=status(records+[(17,edge[:-1]+[token])])
            self.assertEqual(held[0],3,token)
            self.assertNotIn(token,str(held))
        self.frames[4][219,192]=29
        self.assertEqual(status(records)[0],4)

    def test_only_static_tip_attached_to_portrait_can_touch_the_final_board_rim(self):
        f=self.frames[0]
        cv.rectangle(f,(206,891),(697,1032),(239,239,239),-1)
        cv.ellipse(f,(125,944),(60,69),0,0,360,(203,205,176),-1)
        report={}
        self.assertEqual(still.spotlight([f]*18,self.sharp,GRID,A,B,report),[96,42])
        self.assertEqual(report['rings'],[96,24,42,1])
        for point in [(300,520),(615,877),(125,840),(58,877)]:
            g=f.copy()
            cv.circle(g,point,3,(218,212,210),-1)
            self.assertIsNone(still.spotlight([g]*18,self.sharp,GRID,A,B))
        changed=f.copy()
        changed[500,301]=200
        self.assertIsNone(still.spotlight([f]*10+[changed]*8,self.sharp,GRID,A,B))
        f[882:1080,0:198]=42
        self.assertIsNone(still.spotlight([f]*18,self.sharp,GRID,A,B))

    def test_no_partial_or_displaced_circle(self):
        for x,radius in [(315,94),(316,149),(380,120)]:
            f=np.full_like(self.frames[0],42)
            cv.circle(f,(x,743),radius,(177,199,249),-1)
            self.assertIsNone(still.spotlight([f]*18,self.sharp,GRID,A,B))
        self.assertIsNone(still.spotlight(self.frames,self.sharp[:3],GRID,A,B))

    def test_sensitive_or_moving_text_is_always_final(self):
        for label in ['buy','coin4','shop','pay','sale','4:12','+4','-4','4.5','$4','4%','refill','login','energy','free']:
            risk=[11,3,90,103,122,17,20,label]
            self.assertEqual(self.proof(wide=[risk]),(7,[]))
            self.hits.append((4,risk))
            self.assertEqual(self.proof(),(3,[]))
            self.hits.pop()
        for j,v in [(0,7),(2,1),(4,88),(7,38),(8,2)]:
            orig=self.reasons[1][j]
            self.reasons[1][j]=v
            self.assertEqual(self.proof(),(2,[]))
            self.reasons[1][j]=orig

    def add_art(self):
        self.moving[79:89,28:37]=True
        self.moving[109:148,:26]=True
        self.hits += [(4,[11,1,0,28,79,9,10,'$']),(4,[26,4,48,0,109,26,39,'ti'])]
        self.reasons += [[1,11,1,0,28,79,9,10,90],[7,26,4,48,0,109,26,39,1014]]
    def test_weak_mark_requires_moving_support_and_uncut_second_look(self):
        self.add_art()
        self.assertEqual(self.proof()[0],[5,3,5,4,96,42])
        self.assertEqual(self.proof(wide=[self.hits[-2][1]]),(7,[]))
        self.moving[81,28]=False
        self.assertEqual(self.proof(),(2,[]))
    def test_repeated_symbol_is_final_even_at_zero_confidence(self):
        self.add_art()
        self.hits.append((10,self.hits[-2][1]))
        self.assertEqual(self.proof(),(2,[]))
    def test_price_or_tap_is_final_even_at_zero_confidence(self):
        self.add_art()
        for word in ['$1','¥1.99','Tap','buy','sale','pay']:
            self.hits[-2][1][-1]=word
            self.assertEqual(self.proof(),(2,[]))
    def test_uncut_region_is_checked_for_the_actual_affected_frame(self):
        self.add_art()
        def read(f,*args,**kwargs):
            return [[6,1,14,28,79,9,10,'$3']] if f is self.frames[4] else []
        with patch.object(m,'geometry',return_value=GRID),patch.object(m,'locate',return_value=[((5,3),(5,4),A,B,[])]):
            self.assertEqual(still.protected_background(self.frames,self.sharp,self.moving,self.reasons,self.hits,[],read),7)

class AdaptiveBatch(unittest.TestCase):
    def test_truncated_boundary_needs_two_complete_strokes(self):
        full=list(range(270,360,5))+[359]
        edge=list(range(292,360,6))+[359]
        gap=[None]*5
        def read(xs):
            sign,strokes=m.path_summary(xs,89,(270,359))
            return sign,[p[2:] for p in strokes]
        self.assertEqual(read(edge+gap+full+gap+full),(1,[[270,359]]*2))
        self.assertEqual(read(full+gap+full+gap+full[:14]),(1,[[270,359]]*2))
        self.assertEqual(read(full+gap+edge+gap+full)[1],[[270,359],[292,359],[270,359]])
        self.assertIn([292,359],read(edge+gap+full)[1])
        self.assertEqual(read(edge[::-1]+gap+full+gap+full)[0],0)

    def test_only_consensus_allows_longer_batches_and_keeps_end_guard(self):
        from io import BytesIO
        for params in [(False,False,False,19),(True,True,True,20),(True,False,True,31),(True,False,True,17)]:
            with self.assertRaises(Exception),patch.object(still,'packet',side_effect=AssertionError) as packet:
                still.analyze(BytesIO(),*params)
            packet.assert_not_called()
        f=scene()
        with patch.object(still,'packet',return_value=(b'png',f)) as packet,patch.object(m,'unguarded',side_effect=[True,False]):
            self.assertEqual(still.analyze(BytesIO(),True,False,True,30),{'stage':'guard'})
        self.assertEqual(packet.call_count,30)
        self.assertFalse(f.any())

class WorkerStreamBoundary(unittest.TestCase):
    def test_real_worker_dispatch_separates_adaptive_png_batch_and_video(self):
        import io
        import runpy
        import struct
        import json
        class Reader:
            def __init__(self,data):
                self.buffer=io.BytesIO(data)
            def isatty(self):
                return False
        packet=cv.imencode('.png',scene())[1].tobytes()
        chunk=struct.pack('>I',len(packet))+packet
        clip=b'\0\0\0\1\x67' + bytes(25000)
        path=str(Path(still.__file__))
        for n in (18,19,25,30):
            with self.subTest(frames=n),patch.object(sys,'argv',[path,'consensus',str(n)]),\
                patch.object(sys,'stdin',Reader(chunk*n+clip)),patch.object(sys,'stdout',io.StringIO()) as output,\
                patch.object(m,'unguarded',return_value=True),patch.object(m,'inspect',return_value={'stage':'grid'}) as inspect:
                runpy.run_path(path,run_name='__main__')
                self.assertEqual(json.loads(output.getvalue()),{'stage':'grid'})
                inspect.assert_called_once()
                frames,movie=inspect.call_args[0]
                self.assertEqual(len(frames),n)
                self.assertEqual(movie,clip)
                self.assertTrue(all(not f.any() for f in frames))

class ReadCategories(unittest.TestCase):
    def test_currency_and_privacy_categories_are_distinct_and_never_contain_text(self):
        moving=np.zeros((150,120),bool)
        moving[20,40]=True
        samples=[(k,[11,3,86,109,122,11,20,'4:7']) for k in (0,0,2,5)]
        samples+=[(2,[6,1,90,30,20,30,15,'$2.99']),
                  (0,[6,4,72,30,20,30,15,'private@example.com'])]
        self.assertEqual(still.warning_summary(samples,moving),[[1,0,1,1,90],[4,1,0,3,86],[7,0,1,1,72]])
        self.assertEqual(still.risk_type('3.99'),2)
        self.assertEqual(still.risk_type('3.0'),3)
        self.assertEqual(still.risk_type('unpaid'),12)
        self.assertEqual(still.risk_type('energy'),8)
        self.assertEqual(still.risk_type('buy'),9)
        self.assertNotIn('private',str(still.warning_summary(samples,moving)))

class SettledViews(unittest.TestCase):
    def test_motion_before_ocr_ties_and_endpoints(self):
        items=[np.zeros((260,240,3),np.uint8) for _ in range(18)]
        sharp=[1,4,7,10,15]
        self.assertEqual(still.settled_views(items,sharp),([1,7,15],[5,0,0,0]))
        items[7][90:240,88:208]=40
        indices,stats=still.settled_views(items,sharp)
        self.assertEqual(indices,[1,10,15])
        self.assertEqual(stats,[5,4000,0,1])
        self.assertEqual(still.settled_views(items,[1,7,15])[0],[1,7,15])
        # The hand and the items are outside this narrow background test.
        items[7][:]=0
        items[7][240:,:]=255
        self.assertEqual(still.settled_views(items,sharp)[0],[1,7,15])

    def test_original_middle_payment_or_other_control_still_vetoes_a_new_view(self):
        frames=[np.zeros((260,240,3),np.uint8) for _ in range(18)]
        frames[7][96:227,95:200]=38
        for word,kind in [('shop',4),('$3',1),('+4 USD',2),('energy',4),('2:30',2),('login',4)]:
            def see(f,*args,**kwargs):
                return [[6,kind,83,90,120,24,20,word]] if f is frames[7] else []
            with patch.object(still,'readings',see):
                passed,reason=still.pulse_test(frames,[1,4,7,10,15],consensus=True,report={})
            self.assertFalse(passed)
            self.assertEqual(reason[4],1)
