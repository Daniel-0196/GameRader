// Local panel only. One cropped, text-masked RGB buffer tied to the exact
// board receipt or two-frame event clock. No path, URL or file metadata from the phone.
import {constants,lstatSync,openSync,readFileSync,writeFileSync,renameSync,unlinkSync,closeSync,fstatSync} from 'node:fs';
import {crc32,deflateSync,inflateSync} from 'node:zlib';
import {randomUUID} from 'node:crypto';
import {cleanCountdown} from '../event-clock.mjs';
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
function verify(sub) {
  need(typeof sub==='string' && sub.length<810000);
  const packed=Buffer.from(sub,'base64');
  try {
    need(packed.toString('base64')===sub);
    const {buffer,engine}=inflateSync(packed,{info:true,maxOutputLength:size});
    try {
      need(engine.bytesWritten===packed.length && buffer.length===size);
      for(let row=0;row<size;row+=stride)need(buffer[row]===1);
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
    const packed=verify(item.sub);
    try {return {game:item.game,at:item.at,sub:packed.toString('base64'),
      ...(item.capturedAt?{capturedAt:item.capturedAt}:{}),
      ...(['motion','glimpse'].includes(item.source)?{source:item.source}:{}),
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
    const packed=verify(item.sub);
    try {
      const header=Buffer.alloc(13);
      header.writeUInt32BE(width);
      header.writeUInt32BE(height,4);
      header[8]=8;header[9]=2;
      const png=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),chunk('IDAT',packed),chunk('IEND')]);
      try {return {at:item.capturedAt??item.at,recordedAt:item.at,scene:item.source==='clock'?'event':'board',src:'data:image/png;base64,'+png.toString('base64')};}
      finally {png.fill(0);}
    } finally {packed.fill(0);}
  } catch {return null;}
}
