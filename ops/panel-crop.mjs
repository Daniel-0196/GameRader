// Local panel only. One cropped, text-masked RGB buffer tied to the exact
// board receipt or two-frame event clock. No path, URL or file metadata from the phone.
import {constants,lstatSync,openSync,readFileSync,writeFileSync,renameSync,unlinkSync,closeSync,fstatSync} from 'node:fs';
import {crc32,deflateSync,inflateSync} from 'node:zlib';
import {randomUUID} from 'node:crypto';
import {cleanCountdown} from '../event-clock.mjs';
import {validCellChecks} from './cell-effect.mjs';
import {referenceFor,checkedTrial} from './visual-decision.mjs';

const versions=new Map([['gossip','4.14.0'],['tasty','70.0.0'],['foodstars','1.60.0']]);
const file='observer/latest-masked-board.v1';
const width=432,height=456,stride=1+width*3,size=height*stride;
const need=ok=>{if(!ok)throw Error('Private board unavailable');};
const iso=t=>typeof t==='string' && Number.isFinite(Date.parse(t)) && new Date(t).toISOString()===t;
const within=(t,at)=>iso(t) && t<=at && Date.parse(at)-Date.parse(t)<108000;
const secure=s=>s.uid===process.getuid() && !(s.mode&0o077);
function folder(){
  const s=lstatSync('observer');
  need(s.isDirectory() && secure(s));
}
function supported(device,game){
  const matches=device?.apps?.filter(r=>r.game===game);
  return versions.has(game) && matches?.length===1 && matches[0].version===versions.get(game) && matches[0].playInstalled===true;
}
function prepare(pixels) {
  need(Buffer.isBuffer(pixels) && pixels.length===width*height*3);
  const scan=Buffer.alloc(size);
  try {
    for(let row=0,y=0;row<size;row+=stride){
      scan[row]=1;
      for(let x=0;x<stride-1;x++,y++)scan[row+1+x]=pixels[y]-(x<3?0:pixels[y-3]);
    }
    const compressed=deflateSync(scan);
    try {return compressed.toString('base64');} finally {compressed.fill(0);}
  } finally {scan.fill(0);}
}
export function rememberBoard({game,scene,at},pixels,device,capturedAt) {
  need(scene==='board' && supported(device,game) && iso(at));
  if(capturedAt!==undefined)need(within(capturedAt,at));
  save({game,at,...(capturedAt?{capturedAt}:{})},pixels);
}
export function rememberMotion(trial,pixels,device,capturedAt) {
  const {game,traceAt:at,studyAt}=checkedTrial(trial);
  need(supported(device,game) && within(capturedAt,at) && capturedAt>=studyAt);
  save({game,at,capturedAt,source:'motion'},pixels);
}
export function rememberHand(study,trace,pixels,device,capturedAt) {
  const {game,traceAt:at,studyAt}=referenceFor(study,trace);
  need(supported(device,game) && within(capturedAt,at) && capturedAt>=studyAt);
  save({game,at,capturedAt,source:'hand'},pixels);
}
function batchPhoto(ref,view,shot) {
  const at=view?.matchedAt??view?.at;
  return shot.game===ref.game && view?.game===ref.game && view.traceAt===ref.traceAt &&
    within(shot.capturedAt,at) && shot.at===at && shot.capturedAt>=ref.traceAt &&
    ['ready','animation','decoration'].includes(view.stage) && view.motion?.direction!==0 &&
    view.motion?.votes?.length>=2 && view.pair?.length===4 &&
    view.pair.slice(0,2).join()===ref.expected[view.motion.direction===1?0:1].join() &&
    view.pair.slice(2).join()===ref.expected[view.motion.direction===1?1:0].join() &&
    view.grid?.slice(0,3).join()===ref.grid.join();
}
export function rememberBatch(study,trace,view,pixels,device,capturedAt) {
  const ref=referenceFor(study,trace);
  const meta={game:trace.game,at:view?.matchedAt??view?.at,capturedAt,source:'batch'};
  need(supported(device,trace.game) && batchPhoto(ref,view,meta));
  save(meta,pixels);
}
function glimpseReceipt(row,at){
  const {examined,clear,sweeps}=row?.sampling??{};
  return row?.stage==='obscured' && row.traceAt===at && within(at,row.at) &&
    [1,2].includes(sweeps) && Number.isSafeInteger(examined) && examined>=sweeps*3 && examined<=sweeps*15 &&
    Number.isSafeInteger(clear) && clear>=1 && clear<=sweeps*2;
}
export function rememberGlimpse(ref,trial,pixels,device,capturedAt) {
  const {game,traceAt:at,studyAt}=ref;
  need(game==='tasty' && supported(device,game) && within(capturedAt,at) && capturedAt>=studyAt &&
    glimpseReceipt(trial,at));
  save({game,at,capturedAt,source:'glimpse'},pixels);
}
function afterGesture(row,at,capturedAt){
  const t=row?.tutorial;
  const {stage,samples}=row?.effect??{};
  if(row?.game!=='tasty' || t?.proposal!=='merge' || !iso(at) ||
     ![t.traceAt,t.matchedAt,t.decidedAt,t.reservedAt,t.submittedAt].every((value,i,all)=>iso(value) && (!i || value>=all[i-1])) ||
     !within(capturedAt,at) || capturedAt<=t.submittedAt || t.checkedAt!==at ||
     !iso(row.at) || row.at<at || !Number.isSafeInteger(row.submitted) || row.submitted<1 ||
     !Number.isSafeInteger(row.used) || row.used<1 || row.used>20 || row.submitted>row.used+2 || !Array.isArray(samples) ||
     samples.length<2 || samples.length>6)return false;
  if(stage==='source-clear-target-changed')return Number.isSafeInteger(row.confirmed) && row.confirmed>=1 && row.confirmed<=row.submitted && validCellChecks(samples);
  return ['same-pair','uncertain'].includes(stage) && samples.every(v=>Array.isArray(v) &&
    v.length===8 && v.every(n=>Number.isSafeInteger(n) && n>=0 && n<=255));
}
export function rememberEffect(row,pixels,device,capturedAt){
  const at=row?.tutorial?.checkedAt;
  need(afterGesture(row,at,capturedAt) && supported(device,row.game));
  save({game:row.game,at,capturedAt,source:'effect'},pixels);
}
function clock(row){
  const timer=cleanCountdown(row?.countdown);
  return timer && Array.isArray(row.features) && row.features.includes('timer') &&
    (timer.topic==='event'||row.features.includes(timer.topic))?timer:undefined;
}
export function rememberEvent({game,at,source,executed,modelCalls,current},pixels,device) {
  need(source==='foreground' && executed===0 && modelCalls===0 && supported(device,game) && iso(at) &&
    current?.observed===true && current.phase==='hint-event' && current.cost==='unknown' && !current.guard);
  const countdown=clock(current);
  need(countdown);
  save({game,at,source:'clock',countdown},pixels);
}
function save(meta,pixels){
  folder();
  const out={...meta,sub:prepare(pixels)};
  const tmp=file+'.'+randomUUID();
  let created=false;
  try {
    const fd=openSync(tmp,'wx',0o600);
    created=true;
    try {writeFileSync(fd,JSON.stringify(out));} finally {closeSync(fd);}
    renameSync(tmp,file);
    created=false;
  } finally {if(created)try{unlinkSync(tmp);}catch{}}
}

function matches(data,shot) {
  const {stage,last,review}=data.advisor??{};
  if(data.pilot?.enabled!==true || data.pilot.mode!=='autonomous' || !supported(data.device,shot.game) ||
     !iso(shot.at))return false;
  if(shot.source==='effect'){
    const matches=data.pilot.games?.filter(r=>r?.game===shot.game);
    return matches?.length===1 && afterGesture(matches[0],shot.at,shot.capturedAt);
  }
  if(shot.source==='batch'){
    const ref=referenceFor(data.boardStudy,data.handTrace);
    return batchPhoto(ref,data.stillBoard,shot) && stage==='ready' && last?.scene==='board' &&
      last.game===shot.game && last.at===ref.sourceAt && review?.stage==='success' &&
      review.game===shot.game && iso(review.at) && review.at>=last.at && Date.parse(review.at)-Date.parse(last.at)<2500;
  }
  if(shot.source==='hand'){
    const ref=referenceFor(data.boardStudy,data.handTrace);
    return within(shot.capturedAt,shot.at) && shot.game===ref.game && shot.at===ref.traceAt &&
      shot.capturedAt>=ref.studyAt && stage==='ready' && last?.scene==='board' && last.game===shot.game &&
      last.at===ref.sourceAt && review?.stage==='success' && review.game===shot.game && iso(review.at) &&
      review.at>=ref.sourceAt && Date.parse(review.at)-Date.parse(ref.sourceAt)<2500;
  }
  if(shot.source==='motion' || shot.source==='glimpse'){
    const v=data.visualReview,ref=referenceFor(data.boardStudy,data.handTrace);
    if(!within(shot.capturedAt,shot.at) || shot.game!==ref.game || shot.at!==ref.traceAt ||
        shot.capturedAt<ref.studyAt || v?.mode!=='shadow' || v.limit!==3 || !Array.isArray(v.trials) ||
        v.trials.length>3 || v.unavailable || stage!=='ready' || last?.scene!=='board' || last.game!==shot.game ||
        last.at!==ref.sourceAt || review?.stage!=='success' || review.game!==shot.game || !iso(review.at) ||
        review.at<ref.sourceAt || Date.parse(review.at)-Date.parse(ref.sourceAt)>=2500)return false;
    const rows=v.trials.filter(t=>t?.traceAt===shot.at);
    if(rows.length!==1)return false;
    if(shot.source==='glimpse')return glimpseReceipt(rows[0],shot.at);
    if(rows[0].stage!=='complete')return false;
    const evidence=checkedTrial(rows[0]);
    return ref.studyAt===evidence.studyAt && ref.sourceAt===evidence.sourceAt &&
      ref.frames===evidence.frames && ref.votes===evidence.votes &&
      JSON.stringify(ref.expected)===JSON.stringify(evidence.expected);
  }
  if(shot.source==='clock'){
    if(!Array.isArray(data.experience) || data.experience.length>96 || shot.capturedAt!==undefined)return false;
    const rows=data.experience.filter(r=>r?.game===shot.game && r.at===shot.at && r.kind==='hint-event');
    const timer=cleanCountdown(shot.countdown);
    return rows.length===1 && timer && JSON.stringify(clock(rows[0]))===JSON.stringify(timer);
  }
  return shot.source===undefined && (shot.capturedAt===undefined || within(shot.capturedAt,shot.at)) &&
    stage==='ready' && last?.scene==='board' &&
    last.game===shot.game && last.at===shot.at &&
    review?.stage==='success' && review.game===shot.game && iso(review.at) &&
    review.at>=shot.at && Date.parse(review.at)-Date.parse(shot.at)<2500;
}
export function readablePreview(pixels){
  return Buffer.isBuffer(pixels) && pixels.length===width*height*3 && visibleCentre(pixels,false);
}
function visibleCentre(scan,sub=true){
  // Use exactly the same centre test before choosing a masked preview and
  // when validating the packed row stream. Never change or unmask pixels.
  let total=0,hidden=0;
  for(let y=178;y<328;y+=2){
    const row=sub?y*stride+1:y*width*3;
    let r=0,g=0,b=0;
    for(let x=0;x<300;x++){
      const i=row+3*x;
      r=sub?(r+scan[i])&255:scan[i];
      g=sub?(g+scan[i+1])&255:scan[i+1];
      b=sub?(b+scan[i+2])&255:scan[i+2];
      if(x>=132){total++;if(r+g+b<=6)hidden++;}
    }
  }
  return hidden*2<total;
}
function verify(sub,checkCentre=false) {
  need(typeof sub==='string' && sub.length<810000);
  const packed=Buffer.from(sub,'base64');
  try {
    need(packed.toString('base64')===sub);
    const {buffer,engine}=inflateSync(packed,{info:true,maxOutputLength:size});
    try {
      need(engine.bytesWritten===packed.length && buffer.length===size);
      for(let row=0;row<size;row+=stride)need(buffer[row]===1);
      if(checkCentre)need(visibleCentre(buffer));
      // Build only a canonical RGB stream, never forward arbitrary PNG chunks.
      return deflateSync(buffer);
    } finally {buffer.fill(0);}
  } finally {packed.fill(0);}
}
export function privateBoard(data) {
  try {
    folder();
    const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    let item;
    try {
      const s=fstatSync(fd);
      need(secure(s) && s.isFile() && s.nlink===1 && s.size<=810000);
      item=JSON.parse(readFileSync(fd,'utf8'));
    } finally {closeSync(fd);}
    need(matches(data,item));
    const packed=verify(item.sub,item.game==='tasty' && item.source!=='clock');
    try {return {game:item.game,at:item.at,sub:packed.toString('base64'),
      ...(item.capturedAt?{capturedAt:item.capturedAt}:{}),
      ...(['motion','glimpse','effect','hand','batch'].includes(item.source)?{source:item.source}:{}),
      ...(item.source==='clock'?{source:'clock',countdown:cleanCountdown(item.countdown)}:{})};}
    finally {packed.fill(0);}
  } catch {return undefined;}
}
function chunk(type,bytes=Buffer.alloc(0)) {
  const b=Buffer.alloc(12+bytes.length);
  b.writeUInt32BE(bytes.length);
  b.write(type,4);
  bytes.copy(b,8);
  b.writeUInt32BE(crc32(b.subarray(4,-4)),b.length-4);
  return b;
}
export function panelPhoto(data,game) {
  const item=data.privateBoard;
  try {
    need(item?.game===game && matches(data,item));
    const packed=verify(item.sub,item.game==='tasty' && item.source!=='clock');
    try {
      const header=Buffer.alloc(13);
      header.writeUInt32BE(width);
      header.writeUInt32BE(height,4);
      header[8]=8;header[9]=2;
      const png=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),chunk('IDAT',packed),chunk('IEND')]);
      try {return {at:item.capturedAt??item.at,recordedAt:item.at,scene:item.source==='clock'?'event':'board',
        ...(item.source==='effect'?{after:true}:{}),src:'data:image/png;base64,'+png.toString('base64')};}
      finally {png.fill(0);}
    } finally {packed.fill(0);}
  } catch {return null;}
}
