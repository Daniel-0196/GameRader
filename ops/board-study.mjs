// A board label can request new read-only measurements, never a gesture.
// The six captures live only in memory on the pinned observer host.
import {constants,lstatSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {selectedGames} from '../phone-catalog.mjs';

const file='observer/board-measurement.json';
export const title=selectedGames.find(g=>g.id==='tasty');
const need=value=>{if (!value) throw Error('Board measurement unavailable');};
const bounded=(n,max)=>Number.isSafeInteger(n) && n>=0 && n<=max;
export function numbers(a,maxima) {
  need(Array.isArray(a) && a.length===maxima.length && maxima.every((m,i)=>bounded(a[i],m)));
  return a.slice();
}
export function table(a,maxima,max=8) {
  need(Array.isArray(a) && a.length<=max);
  return a.map(row=>numbers(row,maxima));
}
const box=[720,1040,720,784,5700];
const vocab=['merge','move','pair','make','tap','order','cost','guard','item','continue','generator'];
function detail(data) {
  need(data && Array.isArray(data.tokens) && data.tokens.length<=3 && bounded(data.count,42));
  const tokens=data.tokens.map(p=>{
    need(bounded(p.words,120) && bounded(p.good,p.words) && bounded(p.conf,100) &&
      Array.isArray(p.tags) && p.tags.length<=vocab.length && p.tags.every(k=>vocab.includes(k)));
    return {tags:[...new Set(p.tags)],words:p.words,conf:p.conf,good:p.good};
  });
  return {grid:data.grid?.length?numbers(data.grid,[85,410,990,8,6]):[],
    bubble:data.bubble?.length?numbers(data.bubble,[720,1220,690,265]):[],tokens,
    cells:table(data.cells,[6,7,255,255,100,100],14),count:data.count,
    pairs:table(data.pairs,[6,7,6,7,100,255,100,6]),cursor:table(data.cursor,[720,1040,720,784,6000],6)};
}
export function cleanSurvey(data) {
  if (['guard','unavailable','lost-focus','deadline','processing'].includes(data?.stage)) return {stage:data.stage};
  need(data?.stage==='measured' && bounded(data.animated,1000) && data.path?.length===6);
  return {
    stage:'measured',vertical:table(data.vertical,[720,100],14),horizontal:table(data.horizontal,[1040,100],14),
    rims:table(data.rims,[720,1040,138]),matches:table(data.matches,[720,1040,720,1040,100,255,255]),
    motion:table(data.motion,box),light:table(data.light,box),vivid:table(data.vivid,box),
    white:table(data.white,box),path:table(data.path,box,6),
    levels:numbers(data.levels,[255,255,255,255]),animated:data.animated,
    ...(data.detail?{detail:detail(data.detail)}:{})
  };
}
export function studyStatus() {
  try {
    const s=lstatSync(file);
    need(s.isFile() && s.size<=6144 && s.nlink===1 && !(s.mode&0o077) && s.uid===process.getuid());
    const row=JSON.parse(readFileSync(file,{flag:constants.O_RDONLY|constants.O_NOFOLLOW,encoding:'utf8'}));
    const {at,sourceAt,game}=row;
    need(game===title.id && new Date(at).toISOString()===at && new Date(sourceAt).toISOString()===sourceAt);
    return {game,at,sourceAt,...cleanSurvey(row)};
  } catch {return null;}
}
function save(sourceAt,output) {
  const data={at:new Date().toISOString(),game:title.id,sourceAt,...cleanSurvey(output)};
  const tmp=file+'.'+randomUUID();
  writeFileSync(tmp,JSON.stringify(data),{mode:0o600,flag:'wx',flush:true});
  renameSync(tmp,file);
  return data;
}
function measure(input,python) {
  const worker=fileURLToPath(new URL('./board_survey.py',import.meta.url));
  return JSON.parse(execFileSync(python,['-I','-B',worker],{input,cwd:'/',timeout:14500,maxBuffer:6144,
    killSignal:'SIGKILL',stdio:['pipe','pipe','ignore'],env:{HOME:'/nonexistent',PATH:'/usr/bin:/bin',
      LANG:'C.UTF-8',OPENBLAS_NUM_THREADS:'1',OMP_THREAD_LIMIT:'1'}}));
}

export function qualifiedBoard({device,pilot,advisor,now=Date.now()}) {
  const row=pilot?.games?.find(g=>g.game===title.id);
  const last=advisor?.last;
  const app=device?.apps?.find(g=>g.game===title.id);
  return pilot?.enabled===true && row?.fact==='unknown' && row.decision==='hold' &&
    row.reason==='unknown' && row.outcome==='guard' && pilot.updated===row.at &&
    pilot.games.every(g=>!['submitted','pending'].includes(g.outcome) && g.reason!=='ledger') &&
    app?.playInstalled===true && app.version==='70.0.0' && advisor?.stage==='ready' &&
    last?.game===title.id && last.scene==='board' && advisor.review?.stage==='success' &&
    advisor.review.game===title.id && Math.abs(Date.parse(advisor.review.at)-Date.parse(last.at))<2500 &&
    Date.parse(row.at)>=Date.parse(last.at) && Date.parse(row.at)-Date.parse(last.at)<2500 &&
    now>=Date.parse(row.at) && now-Date.parse(row.at)<=60*60000;
}

export function canStudy(ctx) {
  const {advisor,previous,now=Date.now()}=ctx;
  return qualifiedBoard(ctx) && now-Date.parse(advisor.last.at)<=20*60000 &&
    (previous?.sourceAt!==advisor.last.at || (previous.stage==='measured' && !previous.detail));
}

export async function studyBoard({device,pilot,advisor,phone,active,left,wait,python},inspect=measure) {
  if (!active() || left()<40000 || !canStudy({device,pilot,advisor,previous:studyStatus()})) return;
  const source=advisor.last.at;
  let stage='lost-focus',bytes;
  const chunks=[];
  try {
    need(await phone.checkIdle()===true && active());
    if (await phone.visibleGame()!==title.id) return;
    need(await phone.launchState(title)==='target' && active());
    for (let i=0;i<6;i++) {
      if (i) await wait([0,93,183,62,217,124][i]);
      if (left()<17500) {stage='deadline';throw Error();}
      need(active() && await phone.foreground(title) && active());
      const frame=await phone.capture(title);
      const length=Buffer.alloc(4);
      chunks.push(length,frame);
      need(active() && frame.length<=6*1024*1024 && frame.readUInt32BE(16)===720 &&
        frame.readUInt32BE(20)===1280);
      length.writeUInt32BE(frame.length);
    }
    need(active() && await phone.foreground(title) && active());
    stage='processing';
    bytes=Buffer.concat(chunks);
    for (const chunk of chunks)chunk.fill(0);
    const result=cleanSurvey(inspect(bytes,python));
    need(active() && await phone.foreground(title) && active());
    return save(source,result);
  } catch {
    if (active())return save(source,{stage});
  } finally {
    bytes?.fill(0);
    for (const chunk of chunks)chunk.fill(0);
  }
}
