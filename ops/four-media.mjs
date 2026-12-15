// Reviewed Google Play US listings. Slot zero is the publisher's app logo.
// Keep artwork outside git. Refresh the pin AND its caption together when a
// publisher replaces an image. The renderer itself never contacts a network.
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {selectedGames} from '../phone-catalog.mjs';

const pins={
  gossip:[
    {index:0,type:'image/png',sha:'e6cc0e1596ecdcf3d3e31fec2fd42be5366a865f49ba380b756ce185c8fd1186',src:'https://play-lh.googleusercontent.com/pcsb/AEecphaGIK2nDeONHKfpG-GctQ5CBbFELahbD33tpWBD3mVBcU-LTiE_IicNLn4mfWWzazMV86Lu30kJGULN0yKvuwl2rfCRnhk=w240-h480',
     note:''},
    {index:8,type:'image/jpeg',sha:'5f263d26364172f2016205b5d67bd51364ad7ab9a86629199604b30b898105dc',src:'https://play-lh.googleusercontent.com/gnfVP9FLbUh45Cfka4VJ6V2jfpU7YXUkddJ6Oq4Sd7EqT54UxaaeW69_N_8WHPo9tTPCkvKXISXXdMx4a11A=w1052-h592',
     note:'三位顾客的订单并排放在棋盘上方，可以边合成边核对缺少的物品。'},
    {index:6,type:'image/jpeg',sha:'ccef1ca05d524aa795efa563da72e16d2cbeed41f68d0bb76089a722447ece3e',src:'https://play-lh.googleusercontent.com/rUb80FYDwVnNtcqJQJVn61lB1ZAYyUFf6dcZQS-xZqBPx-FQr1sY_5Fvk5OAtjkKCJl0FVtno5zimG_hOovyJns=w1052-h592',
     note:'节日物品出现在格子里，图中的手势指向两个相同的花环。'}
  ],
  tasty:[
    {index:0,type:'image/png',sha:'6f798a6ba4d74d629460695270ac5e1e9fd54a734714f05d06adb698b6da1284',src:'https://play-lh.googleusercontent.com/pcsb/AEecphY5RQGM8H5CKZ2gzeuaD264CN9pV9dnbJ4lTVRe2oMfmMY95vZAtrBpvxEMmv1QOPjT7S3ltC_xq-hL_Sy2SIrPASE1-Q=w240-h480',
     note:''},
    {index:2,type:'image/jpeg',sha:'0982efa297aa1dc87c17c428d6f74d3fa5f0e88b93e938c1987272938b6caeb7',src:'https://play-lh.googleusercontent.com/u4TyCe51jZpgpQkBJb1jq5KDMN4fzahOQBzjtaMIhdaW66PnYwM7LbE5jYHvNR357YzEWaH3pg1z-KUxaV_WJVA=w1052-h592',
     note:'上方列出顾客需要的饮品，棋盘上的两杯果汁正要合成。'},
    {index:6,type:'image/jpeg',sha:'33a84e0359bbfa7ee40c11328ae362b4c1964d84875f1e1d4d7535cba5e22f37',src:'https://play-lh.googleusercontent.com/I29bsPTlI8pVAhjiXgd-i3aZfwZGDs8KrLBMtAxeE3SRMS7ucz810Jy23ah-Ne8DJgVtOiuRYL1Maa38kjE36LU=w1052-h592',
     note:'相册按主题分组，每组卡片下方单独显示收集进度。'}
  ],
  travel:[
    {index:0,type:'image/png',sha:'b71df116eafaafb18100d65b58a3b8a891af2e82080dee8c69645dc585148816',src:'https://play-lh.googleusercontent.com/_YoJBEqLA6qZ0xiulFJWKfubaZmxzyphcW4BwMIXFapkO3ifyuVsnMaLkWQClMPuUnahVtIAtyU_baUHLOdP2A=w240-h480',
     note:''},
    {index:3,type:'image/png',sha:'cdb6c1d5a38cb2b33e145df416ee5aed28bc75baa32fece613452167d694f1c6',src:'https://play-lh.googleusercontent.com/-ZLjdIGuE_XyjaPCa7nnQgt7NEgXZuITCfjUYxspABUJJv0RRCHHjGuRWuN3kyf3tc31vd4okxMjAy0Eh8S_Sg=w1052-h592',
     note:'沙滩棋盘上有贝壳、海星和沙堡。浅色格线划出了可放置物品的区域。'},
    {index:4,type:'image/png',sha:'3bf94aab7cf9dd3f4b1f468f283d6874bb6e2db3ffbe45d3d7c8d90c29504451',src:'https://play-lh.googleusercontent.com/LZoSA6ymVjIQTuf_S0KgBROA0VjNL8FXAJvawhZajnzFs9InYRLZ3MVIF_ODK_3gqp9-5O8bsXO26LbmiJhB9kM=w1052-h592',
     note:'另一块棋盘以水果和花朵为主，可以对照物品种类和占格情况。'}
  ],
  foodstars:[
    {index:0,type:'image/png',sha:'a0b386b1a54c3858bdb9e83a31361030983f1983a0e205faffa0e0da40d7eb95',src:'https://play-lh.googleusercontent.com/Im8ZgA8vxRQwoc0PdmVjkPEPpU115CAsXfXuYc830Px6r4O7N-g2xY-7xM40CpIdz4oJKQRQY94uKGvHOpRj-o0=w240-h480',
     note:''},
    {index:2,type:'image/jpeg',sha:'3bab651a3d23aae2171866e85decc9f7fb84bb241a5a2dbecdc591cb8a547c49',src:'https://play-lh.googleusercontent.com/WWlNQDLGmWdu7Jipr8YXYxzv50otxLu16nPqHDIczy_9LZ6IxlKmV0AbQoQbjKPUpC-BJR3bBiZ5b9GuoM9tmeA=w1052-h592',
     note:'箭头从棋盘里的食材指向顾客订单，展示了从合成到交付的步骤。'},
    {index:6,type:'image/jpeg',sha:'3304d30a981e715765fc0680790240de692c6c9dec7ad5064a8d98245c655ca2',src:'https://play-lh.googleusercontent.com/5OCPBA-IVqSw5CgfGO2L6CLAo8QUFtzdznT83uL2lX9iP32ttt6iEEh_jnPXIuafo0-ABUw_Z3GqSmFKDs0IUw=w1052-h592',
     note:'剪贴簿以照片和贴纸呈现活动，页面上可以看到多个收集位置。'}
  ]
};
export function selectedMedia(game,source) {
  const out={logo:null,shots:[]};
  if(!selectedGames.some(x=>x.id===game) || !Array.isArray(source?.[game]))return out;
  for(const pin of pins[game]){
    const assets=source[game].filter(a=>a?.index===pin.index);
    if(assets.length!==1)continue;
    const {b64}=assets[0];
    if(typeof b64!=='string' || b64.length>1000000)continue;
    const bytes=Buffer.from(b64,'base64');
    if(bytes.toString('base64')!==b64 || createHash('sha256').update(bytes).digest('hex')!==pin.sha)continue;
    const asset={src:'data:'+pin.type+';base64,'+b64,index:pin.index,note:pin.note};
    if(!pin.index)out.logo=asset;
    else out.shots.push(asset);
  }
  return out;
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
  if(Object.values(rows).some(r=>r.length<3)){
    console.error('部分官方素材未通过校验。对应位置保留文字或其他已验证截图。');
    process.exitCode=1;
  }
  process.stdout.write(JSON.stringify(rows)+'\n');
}
