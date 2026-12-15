// Motion observations stay on the observer host. A separate, optional shadow
// review may use masked thumbnails. The full clip never leaves the host.
import {constants,lstatSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {qualifiedBoard,studyStatus,title,table,numbers} from './board-study.mjs';
import {localDiagnosis} from '../prompts.mjs';

const file='observer/tutorial-trace.json';
const stages=['guard','grid','prompt','prompt-changed','pair','video','decoder','motion',
  'tracked','animation','unavailable','foreground','timeout','inspect'];
const need=value=>{if(!value)throw Error('No tutorial trace');};
const count=(n,max)=>{need(Number.isSafeInteger(n)&&n>=0&&n<=max);return n;};

export function cleanTrace(data) {
  need(stages.includes(data.stage));
  const out={stage:data.stage};
  if(data.resampled===true)out.resampled=true;
  if(data.lattice)out.lattice=numbers(data.lattice,[3,3,1]);
  if (data.grid)out.grid=numbers(data.grid,[85,410,990,8,6]);
  if (data.candidates!==undefined)out.candidates=count(data.candidates,84);
  if (data.pair)out.pair=numbers(data.pair,[6,7,6,7]);
  if (data.quality)out.quality=table(data.quality,[100,255,100],6);
  if (data.steady) {
    need(Array.isArray(data.steady) && data.steady.length<=6);
    out.steady=data.steady.map(i=>count(i,5));
    out.identical=count(data.identical,out.steady.length);
    out.drift=numbers(data.drift,Array(6).fill(720*1280));
  }
  if (data.motion) {
    const {frames,tracked,clear,outside,span,votes,direction}=data.motion;
    need([-1,0,1].includes(direction) && Array.isArray(votes)&&votes.length<=5);
    out.motion={frames:count(frames,360),tracked:count(tracked,frames),clear:count(clear,frames),
      outside:count(outside,180*320),span:span?.length?numbers(span,[720,720]):[],direction,
      votes:votes.map(row=>{
        need([-1,1].includes(row?.[0]));
        return [row[0],...numbers(row.slice(1),[360,720,720])];
      })};
  }
  return out;
}
export function traceStatus() {
  try {
    const s=lstatSync(file);
    need(s.isFile() && s.size<=2048 && s.nlink===1 && !(s.mode&0o077) && s.uid===process.getuid());
    const raw=JSON.parse(readFileSync(file,{encoding:'utf8',flag:constants.O_RDONLY|constants.O_NOFOLLOW}));
    const {game,at,studyAt}=raw;
    need(game===title.id && new Date(at).toISOString()===at && new Date(studyAt).toISOString()===studyAt);
    return {game,at,studyAt,...cleanTrace(raw)};
  } catch {return null;}
}
function save(studyAt,data) {
  const output={game:title.id,at:new Date().toISOString(),studyAt,...cleanTrace(data)};
  const tmp=file+'.'+randomUUID();
  writeFileSync(tmp,JSON.stringify(output),{mode:0o600,flag:'wx',flush:true});
  renameSync(tmp,file);
  return output;
}

export function canTrace(ctx,study,previous,now=Date.now()) {
  const detail=study?.detail;
  // One new read-only clip if the previous one could not establish
  // geometry. Never retry after a conflict, a guard or any proposed input.
  const resample=previous?.game===title.id && previous.stage==='grid' && !previous.resampled &&
    !previous.grid && !previous.motion && !previous.lattice?.[2] &&
    Date.parse(previous.at)>=Date.parse(study?.at) && now>=Date.parse(previous.at) &&
    now-Date.parse(previous.at)<20*60000 &&
    ctx.pilot?.games?.some(r=>r.game===title.id && r.used===0 && r.submitted===0 && !r.tutorial);
  return qualifiedBoard({...ctx,now}) && study?.game===title.id && study.stage==='measured' &&
    study.sourceAt===ctx.advisor.last.at && (previous?.studyAt!==study.at || resample) &&
    now>=Date.parse(study.at) && now-Date.parse(study.at)<=30*60000 &&
    detail?.tokens.length===3 && detail.tokens.every(p=>p.tags.includes('merge') &&
      p.tags.every(v=>['merge','item','pair','move','make'].includes(v))) &&
    detail.grid.length===5 && detail.bubble.length===4 &&
    detail.pairs.filter(p=>p[4]>=92 && p[5]<=12 && p[6]<=13).length===1;
}

function inspect(stream,python) {
  const worker=fileURLToPath(new URL('./animated_merge.py',import.meta.url));
  return JSON.parse(execFileSync(python,['-I','-B',worker],{input:stream,cwd:'/',timeout:20000,
    maxBuffer:4096,killSignal:'SIGKILL',stdio:['pipe','pipe','ignore'],env:{HOME:'/nonexistent',
      PATH:'/usr/bin:/bin',LANG:'C.UTF-8',OPENBLAS_NUM_THREADS:'1',OMP_THREAD_LIMIT:'1',
      OPENCV_FFMPEG_THREADS:'1'}}));
}

export async function traceBoard(ctx,{analyze=inspect,diagnose=localDiagnosis,study=studyStatus()}={}) {
  const {active,left,phone,wait,python}=ctx;
  const prior=traceStatus();
  if (!active() || left()<62000 || !canTrace(ctx,study,prior))return;
  const finish=data=>save(study.at,{...data,resampled:prior?.studyAt===study.at});
  let stage='foreground', stream, clip, capturedAt;
  const chunks=[],times=[];
  try {
    need(await phone.checkIdle()===true && active());
    if (await phone.visibleGame()!==title.id) return;
    need(await phone.launchState(title)==='target' && active());
    for (let i=0;i<6;++i) {
      if (left()<26000){stage='timeout';throw Error();}
      if (i)await wait([0,65,134,93,39,192][i]);
      need(active() && await phone.foreground(title) && active());
      const frame=await phone.capture(title);
      times.push(new Date().toISOString());
      const length=Buffer.alloc(4);
      chunks.push(length,frame);
      need(frame.length<=6*1024*1024 && frame.readUInt32BE(16)===720 && frame.readUInt32BE(20)===1280);
      length.writeUInt32BE(frame.length);
      if (i===0 || i===5) {
        const e=diagnose(frame,left,{explain:true});
        if (e.guard || e.tags.join(',')!=='unknown' || e.reading!=='no-cue') {
          stage='guard';throw Error();
        }
      }
      if (i===0 && active() && left()>52000) {
        try {capturedAt=new Date().toISOString();clip=await phone.tutorialMotion(title);} catch {clip=null;}
        need(active() && await phone.foreground(title));
      }
    }
    need(active() && await phone.foreground(title) && active());
    stage='inspect';
    stream=Buffer.concat(clip?[...chunks,clip]:chunks);
    for (const c of chunks)c.fill(0);
    clip?.fill(0);
    const data=cleanTrace(analyze(stream,python));
    stage='foreground';
    need(active() && await phone.foreground(title) && active());
    const saved=finish(data);
    if(clip?.length && ['tracked','animation'].includes(saved.stage) && typeof ctx.reviewMotion==='function'){
      try {
        await ctx.reviewMotion({study,trace:saved,capturedAt,video:stream.subarray(stream.length-clip.length)});
      } catch { /* A forecast is never a permission or a reason to replace a measurement. */ }
    }
    if(['tracked','animation'].includes(saved.stage) && ctx.previewHand && left()>69500 && active()){
      try{
        // Individual chunks have already been wiped. Borrow the original
        // bytes in the bounded measurement stream until the finally block.
        let cursor=0;
        const imageList=times.map(at=>{
          const length=stream.readUInt32BE(cursor);cursor+=4;
          need(length>=24 && length<=6*1024**2 && cursor+length<=stream.length-clip.length);
          const image=stream.subarray(cursor,cursor+length);cursor+=length;
          return {at,image};
        });
        need(cursor===stream.length-clip.length);
        ctx.previewHand(study,saved,imageList);
      }catch { /* optional, private, and independent of the gesture proof */ }
    }
    return saved;
  } catch {
    if (active())return finish({stage});
  } finally {
    for (const c of chunks)c.fill(0);
    stream?.fill(0);clip?.fill(0);
  }
}
