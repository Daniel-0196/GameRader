import {createHash} from 'node:crypto';
import {lstatSync,writeFileSync} from 'node:fs';
import {selectedGames} from '../phone-catalog.mjs';
import {focusStatus} from './focus.mjs';

// One operator-approved review, pinned to the already-held device session.
// Never renew on timer ticks or a new installation grant.
const seal='6525c6f64c0f22dd8b6ded580e582c7e78ad5679400b75e346a64a44d5ee5f88';
const versions={foodstars:'1.60.0',gossip:'4.14.0',tasty:'70.0.0'};
export function currentReview(g) {
  return Boolean(!process.env.INVOCATION_ID && g?.state?.stage==='manual-review' &&
    g.since<=Date.now() && Date.now()<g.installUntil &&
    createHash('sha256').update(g.since+'/'+g.state.at).digest('hex')===seal);
}
const here=f=>lstatSync('observer/'+f,{throwIfNoEntry:false});
const add=(f,status)=>writeFileSync('observer/'+f,JSON.stringify({status,at:Date.now()})+'\n',
  {mode:0o600,flush:true,flag:'wx'});

export function foodAgreement(s) {
  if (!s || s.layouts?.length!==2 || s.buttons?.length!==1 || s.detail?.length!==2) return false;
  const [x,y,w,h,color]=s.buttons[0];
  if(color!=='green' || Math.abs(x-229)>2 || Math.abs(y-924)>2 ||
      Math.abs(w-262)>3 || Math.abs(h-96)>3) return false;
  const exact=([word,u,v,p,q,confidence])=>word==='agree' && confidence>=86 &&
    Math.abs(u+p/2-360)<=6 && Math.abs(v+q/2-975)<=6 && p>=96 && p<=120 && q>=27 && q<=44;
  for (const r of s.layouts) {
    if (r.words<5 || r.words>8 || !r.documents || r.labels.some(a=>!exact(a) || a[6]!==1) ||
        r.labels.length>1 || !['terms','privacy','legal','use'].every(k=>r.flags.includes(k)) ||
        r.flags.some(k=>!['terms','privacy','legal','use','accepted'].includes(k))) return false;
  }
  return s.layouts.some(r=>r.labels.length===1) &&
    s.detail.every(([n,labels,extra])=>n<=3 && labels.length===1 && exact(labels[0]) && extra===false);
}
export async function reviewEntry({phone,device,active,inspect,study,sleep}) {
  const id='foodstars';
  const game=selectedGames.find(g=>g.id===id);
  const valid=()=>active() && currentReview(focusStatus()) &&
    device.apps.some(a=>a.game===id && a.playInstalled && a.version===versions[id]) &&
    Date.now()-Date.parse(device.at)<98000;
  if (!valid()) return {stage:'paused'};
  const action='entry-'+id+'-terms';
  const read=async()=>study({phone,device,active:valid,inspect,wanted:id});
  const first=await read();
  if (here(action+'.reserved')) return {...first,previous:here(action+'.sent')?'submitted':'unconfirmed'};
  if (first.stage!=='screen' || !foodAgreement(first.summary)) return first;
  await sleep(660);
  const second=await read();
  if (second.stage!=='screen' || !foodAgreement(second.summary)) return second;
  if (first.proof!==second.proof || JSON.stringify(first.summary.buttons)!==JSON.stringify(second.summary.buttons))
    return {game:id,stage:'unstable',summary:second.summary};
  const ok=await phone.confirmEntry(game,first.proof,second.proof,()=>{
    if (!valid() || here(action+'.reserved')) throw Error();
    add(action+'.reserved','reserved');
  });
  if (ok!==true) return {game:id,stage:'not-sent'};
  add(action+'.sent','submitted');
  return {game:id,stage:'submitted',kind:'terms'};
}
