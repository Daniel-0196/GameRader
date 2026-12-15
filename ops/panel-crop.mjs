// Local panel only. One cropped, text-masked RGB buffer tied to the exact
// successful board receipt. No path, URL or file metadata from the phone.
import {constants,lstatSync,openSync,readFileSync,writeFileSync,renameSync,unlinkSync,closeSync,fstatSync} from 'node:fs';
import {crc32,deflateSync,inflateSync} from 'node:zlib';
import {randomUUID} from 'node:crypto';

const versions=new Map([['gossip','4.14.0'],['tasty','70.0.0'],['foodstars','1.60.0']]);
const file='observer/latest-masked-board.v1';
const width=432,height=456,stride=1+width*3,size=height*stride;
const need=ok=>{if(!ok)throw Error('Private board unavailable');};
const iso=t=>typeof t==='string' && new Date(t).toISOString()===t;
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
export function rememberBoard({game,scene,at},pixels,device) {
  need(scene==='board' && supported(device,game) && iso(at));
  folder();
  const out={game,at,sub:prepare(pixels)};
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
  return stage==='ready' && data.pilot?.enabled===true && data.pilot.mode==='autonomous' &&
    supported(data.device,shot.game) && last?.scene==='board' &&
    last.game===shot.game && iso(shot.at) && last.at===shot.at &&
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
    try {return {game:item.game,at:item.at,sub:packed.toString('base64')};}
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
      try {return {at:item.at,src:'data:image/png;base64,'+png.toString('base64')};}
      finally {png.fill(0);}
    } finally {packed.fill(0);}
  } catch {return null;}
}
