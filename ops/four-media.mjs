// The only public graphics allowed in the device report are verified app logos.
// Never use a store screenshot as evidence of a device observation.
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {selectedGames} from '../phone-catalog.mjs';

const pins={
  gossip:[{index:0,type:'image/png',sha:'e6cc0e1596ecdcf3d3e31fec2fd42be5366a865f49ba380b756ce185c8fd1186',
    src:'https://play-lh.googleusercontent.com/pcsb/AEecphaGIK2nDeONHKfpG-GctQ5CBbFELahbD33tpWBD3mVBcU-LTiE_IicNLn4mfWWzazMV86Lu30kJGULN0yKvuwl2rfCRnhk=w240-h480'}],
  tasty:[{index:0,type:'image/png',sha:'6f798a6ba4d74d629460695270ac5e1e9fd54a734714f05d06adb698b6da1284',
    src:'https://play-lh.googleusercontent.com/pcsb/AEecphY5RQGM8H5CKZ2gzeuaD264CN9pV9dnbJ4lTVRe2oMfmMY95vZAtrBpvxEMmv1QOPjT7S3ltC_xq-hL_Sy2SIrPASE1-Q=w240-h480'}],
  travel:[{index:0,type:'image/png',sha:'b71df116eafaafb18100d65b58a3b8a891af2e82080dee8c69645dc585148816',
    src:'https://play-lh.googleusercontent.com/_YoJBEqLA6qZ0xiulFJWKfubaZmxzyphcW4BwMIXFapkO3ifyuVsnMaLkWQClMPuUnahVtIAtyU_baUHLOdP2A=w240-h480'}],
  foodstars:[{index:0,type:'image/png',sha:'a0b386b1a54c3858bdb9e83a31361030983f1983a0e205faffa0e0da40d7eb95',
    src:'https://play-lh.googleusercontent.com/Im8ZgA8vxRQwoc0PdmVjkPEPpU115CAsXfXuYc830Px6r4O7N-g2xY-7xM40CpIdz4oJKQRQY94uKGvHOpRj-o0=w240-h480'}]
};
export function selectedLogo(game,source) {
  if(!selectedGames.some(x=>x.id===game) || !Array.isArray(source?.[game]))return null;
  const items=source[game].filter(a=>a?.index===0);
  const b64=items.length===1 && items[0].b64;
  if(typeof b64!=='string'||b64.length>300000)return null;
  const bytes=Buffer.from(b64,'base64');
  if(bytes.toString('base64')!==b64||createHash('sha256').update(bytes).digest('hex')!==pins[game][0].sha)return null;
  return 'data:image/png;base64,'+b64;
}
async function get(pin,request) {
  const {src,sha,index,type}=pin;
  if(!/^https:\/\/play-lh\.googleusercontent\.com\/(?:pcsb\/)?[a-zA-Z0-9_-]{30,250}=w[0-9]+-h[0-9]+$/.test(src))throw Error();
  const r=await request(src,{credentials:'omit',referrerPolicy:'no-referrer',redirect:'error',
    headers:{Accept:'image/jpeg,image/png,image/webp'},signal:AbortSignal.timeout(12000)});
  if(!r.ok || !r.body || r.headers.get('content-type')!==type){
    await r.body?.cancel();
    throw Error();
  }
  let size=0;
  const chunks=[];
  for await(const b of r.body){
    size+=b.byteLength;
    if(size>750000)throw Error();
    chunks.push(b);
  }
  const bytes=Buffer.concat(chunks);
  if(createHash('sha256').update(bytes).digest('hex')!==sha)throw Error();
  return {index,b64:bytes.toString('base64')};
}
export async function collectMedia(request=fetch) {
  const output={};
  for(const {id} of selectedGames) {
    const results=await Promise.allSettled(pins[id].map(p=>get(p,request)));
    output[id]=results.filter(r=>r.status==='fulfilled').map(r=>r.value);
  }
  return output;
}
if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  if(process.argv.length!==2 || process.stdout.isTTY)throw Error('请将输出重定向到本地素材文件');
  const rows=await collectMedia();
  if(Object.values(rows).some(r=>r.length!==1)){
    console.error('部分游戏 Logo 未通过校验。对应位置只显示游戏名称。');
    process.exitCode=1;
  }
  process.stdout.write(JSON.stringify(rows)+'\n');
}
