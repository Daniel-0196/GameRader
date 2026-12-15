// Offline renderer. Pipe the private status or supply an owner-only file.
// node ops/four-panel.mjs - /absolute/panel.html [logos.json]
import {cleaned} from './device-history.mjs';
import {checkedTrial,referenceFor} from './visual-decision.mjs';
import {panelPhoto} from './panel-crop.mjs';
import {selectedLogo} from './four-media.mjs';
import {readFileSync, writeFileSync, lstatSync, constants, openSync, closeSync, fstatSync, ftruncateSync, fchmodSync, readSync} from 'node:fs';
import {isAbsolute,resolve} from 'node:path';
import {timeline} from './session-view.mjs';
import {selectedGames} from '../phone-catalog.mjs';

const [input,second,third,fourth]=process.argv.slice(2);
// Keep old scripts usable but never read the former public feed argument.
const legacy=!!third && /\.html?$/i.test(third);
const output=legacy?third:second,assetsPath=legacy?fourth:third;
const valid=b=>{if(!b)throw Error('无法核对本次观察数据');};
valid([4,5,6].includes(process.argv.length) && (legacy||!fourth) && isAbsolute(output) && /\.html?$/i.test(output) &&
  [input,legacy?second:null,assetsPath].filter(Boolean).every(path=>resolve(path)!==resolve(output)));
function load(path,limit=1024*1024) {
  if(path==='-' && path===input){
    const bytes=Buffer.alloc(limit+1);
    try {
      let n=0,r;
      while(n<=limit && (r=readSync(0,bytes,n,bytes.length-n,null)))n+=r;
      valid(n<=limit);
      return JSON.parse(bytes.toString('utf8',0,n));
    } finally {bytes.fill(0);}
  }
  const stat=lstatSync(path);
  valid(stat.isFile() && stat.size<=limit);
  return JSON.parse(readFileSync(path,{encoding:'utf8',flag:constants.O_NOFOLLOW|constants.O_RDONLY}));
}
let data,art;
try {data=load(input);art=assetsPath?load(assetsPath,5*1024*1024):{};}
catch {throw Error('无法核对本地快照或游戏 Logo');}
valid(data && typeof data==='object' && !Array.isArray(data));
const games=selectedGames.map(({id,name,pkg})=>({id,name,pkg,cn:id==='gossip'?'绯闻港口':''}));
const phases=new Map(Object.entries({
  'hint-feature':'玩法提示','hint-event':'活动提示','hint-merge':'合成提示','hint-order':'订单提示','hint-continue':'继续提示','hint-instruction':'操作提示',
  'cost-or-guard':'安全暂停 · 消耗待核实','screen-guard':'安全暂停 · 需复核界面','energy-hint':'安全暂停 · 体力提示',
  'idle':'设备或空闲状态未确认','paused':'观察已暂停','loading':'游戏加载中','capture':'未取得画面','screen':'画面校验未通过',
  'foreground':'前台未确认','detector':'未完成识别','disagreement':'两帧提示不一致','unclassified':'画面未分类'
}));
const stages=new Map(Object.entries({
  'check-storage':'待核对可用空间','check-source':'待核对安装来源','verify-install':'安装待复核','submitted':'安装请求已提交，待复核',
  'installed':'安装状态待复核','check-screen':'待核对画面','check-app':'待核对应用','blocked':'暂停观察，待复核','observed':'已识别界面提示',
  'expired':'安装时段已结束','check-listing':'待核对商店详情','opening':'正在打开商店页','reserved':'已预留安装次数，结果未确认',
  'check-focus':'前台应用待复核','check-device':'待核对设备','manual-review':'待人工复核','loading':'加载中','pause':'已暂停',
  'check-page':'商店初审待复核','no-space':'可用空间不足','cooldown':'等待下轮检查'
}));
const details=new Map(Object.entries({
 'games-profile':'Play Games 登录或建档提示','google-service':'Google 服务窗口在前台','permissions':'系统权限提示',
 'launcher':'当前为设备桌面','other-window':'前台与目标不符','target':'待复核游戏前台',
 'idle-check':'空闲状态待核','page-read':'读取商店页面待复核','focus-changed':'前台已变化','page-ready':'已识别详情页',
 'not-store':'商店不在前台','focus-invalid':'前台未确认','store-window':'商店窗口待核','install':'安装入口待核','size':'页面尺寸待核',
 'blocked-account':'疑似账号提示','blocked-subscription':'疑似订阅提示','blocked-payment':'疑似支付提示',
 'blocked-safety':'疑似安全提示','blocked-overlay':'疑似浮层遮挡','blocked-disclosure':'疑似说明弹窗','blocked-other':'提示类型待核',
 'blocked':'商店提示需要核实','button':'按钮无法确认','obscured':'页面有遮挡','ambiguous':'页面存在歧义','guard':'安全检查未通过','title':'标题待核对','publisher':'发行方待核对',
 'layout':'布局待核对','unstable':'画面未稳定','dialog':'弹窗待确认','loading':'页面加载中','developer':'开发者待核对','no-install':'未确认安装入口',
 'sensitive':'触发安全检查','no-button':'未找到匹配的按钮','wrong-app':'应用不匹配','identity':'应用身份未确认','window':'窗口待核对',
 'package':'应用包待核对','anchor':'定位标记未确认','wrong-size':'画面尺寸不符','no-page':'未取得详情页','unavailable':'详情不可用',
 'bounds':'按钮范围未确认','action':'操作未确认','metadata':'应用详情待核对','detail':'详情页待确认','invalid':'页面无效','invalid-xml':'无法读取布局'
}));
// OCR modes inspect one image. Agreement is only a label match. A stable
// game cue, by contrast, requires two consecutive frames (guide-status).
const labels=new Map(Object.entries({
  'consent':'协议或隐私','sign-in':'登录或注册','payment':'购买或支付','personal':'个人信息',
  'provider':'账号服务','link':'外部链接','long-number':'连续数字','price':'金额','currency':'货币符号',
  'at-sign':'邮箱符号','account-risk':'安全相关字样','none':'未命中','invalid':'识别无效'
}));
const risks=new Map(Object.entries({
  'restriction':'限制提示','challenge':'验证码','verification':'验证提示','security-notice':'安全提示',
  'warning-notice':'警告提示','blocked-word':'受阻字样','block-word':'阻挡或方块字样'
}));
const checks=new Map(Object.entries({
  'consent':'人工查看弹窗标题与适用条款，确认是否需要本人同意。暂不点选。',
  'sign-in':'先核对是否为账号登录、游戏建档或普通提示，由本人决定如何处理。',
  'payment':'核对商品、价格和确认按钮。暂不进入购买或订阅流程。',
  'personal':'检查是否涉及个人资料或聊天界面。仅在返回游戏主界面后再观察。',
  'provider':'先确认账号服务窗口是否遮挡游戏。由本人处理账号选择。',
  'link':'确认提示是否指向外部网页，暂不打开链接。',
  'account-risk':'核对提示所在位置及上下文。游戏教学也可能触发安全词，暂不操作。',
  'long-number':'核对数字所在区域是否涉及账号信息，暂不记录数字内容。',
  'price':'核对是否有标价或付费选项，暂不确认交易。',
  'currency':'核对货币标记是否属于价格或游戏资源，暂不消耗。',
  'at-sign':'核对是否出现账号或联系方式，暂不填写或提交。'
}));
function guardView(guard) {
  const {psm11:a,psm6:b,risk11:x,risk6:y}=guard??{};
  const unknown={tag:'分类待复核',summary:'双路证据不足',modes:[],
    next:'先人工核对当前弹窗和前台应用，确认界面安全后再观察。'};
  // Ignore supplied agree/riskAgree and never render unrecognised categories.
  if (!labels.has(a) || !labels.has(b) || (a==='none' && b==='none') ||
      (x!==undefined && (a!=='account-risk' || !risks.has(x))) ||
      (y!==undefined && (b!=='account-risk' || !risks.has(y)))) return unknown;
  const hits=[...new Set([a,b].filter(k=>checks.has(k)))];
  const tag=hits.length?'疑似'+hits.map(k=>labels.get(k)).join(' / '):'分类待复核';
  const mode=(kind,sub)=>labels.get(kind)+(risks.has(sub)?' · '+risks.get(sub):'');
  const modes=[mode(a,x),mode(b,y)];
  const summary=[a,b].includes('invalid')?'双路证据不足'
    : [a,b].includes('none')?'仅一路命中'
    : a!==b?'双路分类不一致'
    : a!=='account-risk'?'双路分类一致'
    : !x || !y?'双路大类一致，细分待核'
    : x===y?'双路分类一致':'双路大类一致，细分不同';
  const next=hits.length===1?checks.get(hits[0]):hits.length>1?
    '两路分类有分歧。先人工核对弹窗和背景文字，暂不点选或提交。':unknown.next;
  return {tag,summary,modes,next};
}
const storeStages=new Set(['check-listing','opening','check-focus','check-page']);
const installStages=new Set(['reserved','submitted','verify-install','installed']);
const nextCheck=new Map(Object.entries({
  'energy-hint':'先核实操作是否扣除体力以及消耗数量，暂不操作。',
  'cost-or-guard':'先查看资源图标和确认按钮，排除付费与资源消耗后再评估。',
  'loading':'等待加载结束，再确认同一游戏的界面是否稳定。',
  'disagreement':'待动画或弹窗稳定后，对照连续两帧，再判断提示是否持续。',
  'unclassified':'核对是否存在多个操作提示，先区分弹窗、引导与主界面。',
  'idle':'先确认设备空闲，再核验前台游戏。',
  'paused':'核对观察窗口和设备状态，恢复后再采集。',
  'foreground':'核对前台包名和游戏身份，再检查首屏。',
  'capture':'先核验截屏链路，取得有效画面后再识别。',
  'screen':'核对画面尺寸和方向，再检查首屏。'
}));
const esc=v=>String(v).replace(/[&<>"']/g,s=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[s]));
const two=n=>String(n).padStart(2,'0');
const when=value=>{
  const n=typeof value==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value) ? Date.parse(value)
    : typeof value==='number'?value:NaN;
  return n>=Date.UTC(2020,0) && n<Date.UTC(2099,0)?Math.floor(n):0;
};
const fmt=(t,year=false)=>{
  if(!when(t))return '时间未确认';
  const d=new Date(t+8*3600e3);
  return (year?d.getUTCFullYear()+' 年 ':'')+two(d.getUTCMonth()+1)+' 月 '+two(d.getUTCDate())+' 日 '+two(d.getUTCHours())+':'+two(d.getUTCMinutes());
};

const get=(rows,id)=>Array.isArray(rows) && rows.filter(r=>r?.game===id).length===1?rows.find(r=>r?.game===id):null;
// The pilot's ledger is independent of the earlier observer and manual entry
// receipts. Never pass model output, OCR, URLs or diagnostics into the page.
const modelName='SmolLM2-135M-Instruct-Q8_0';
const facts=new Map(Object.entries({
  terms:'疑似协议提示','google-login':'疑似 Google 登录',story:'剧情提示',merge:'合成提示',play:'开始游戏按钮',
  loading:'加载中',blocked:'操作受限',unknown:'画面待识别',observe:'观察画面'
}));
const proposals=new Map(Object.entries({
  terms:'处理协议提示','google-login':'处理 Google 登录提示',story:'推进剧情',merge:'合成物品',play:'进入游戏',
  hold:'暂停操作',observe:'只观察',wait:'等待'
}));
const results=new Map(Object.entries({
  pending:'待核对发送结果',submitted:'已发送，待复核',changed:'画面有变化',unchanged:'画面未变化',
  held:'已暂停',waiting:'等待下轮',unavailable:'本轮不可用',budget:'达到动作上限',
  guard:'安全检查拦截',observed:'仅完成观察',mismatch:'校验不一致',review:'待复核',technical:'技术异常'
}));
const reasons=new Map(Object.entries({
  consent:'协议提示待核',login:'登录提示待核',energy:'可能消耗体力',purchase:'疑似购买提示',
  verification:'验证提示待核',account:'账号提示待核',ambiguous:'操作目标不明确',unknown:'原因待核',
  loading:'游戏加载中',foreground:'前台未确认',idle:'设备空闲状态待核','same-screen':'与上次画面相同',
  age:'疑似年龄声明',settings:'发现设置选项',tracking:'发现跟踪或可选授权提示',data:'发现数据处理提示',
  profile:'需选择游戏档案',permission:'系统权限提示',recognition:'未取得有效识别结果',unstable:'两次画面不一致',
  unsupported:'暂不支持',unsafe:'未通过安全检查',model:'模型结果待核',review:'需要复核',none:''
}));
const pilot=data.pilot;
const present=pilot!=null;
const numeric=n=>Number.isSafeInteger(n) && n>=0 && n<=1_000_000;
const utc=s=>typeof s==='string' && when(s) && new Date(when(s)).toISOString()===s.replace(/(\d\d:\d\d:\d\d)Z$/,'$1.000Z')?when(s):0;
const identified=pilot?.model===modelName && !pilot?.unavailable;
const budget=identified && numeric(pilot.limit) && pilot.limit>0?pilot.limit:null;
const refreshed=identified?utc(pilot.updated):0;
const auto=identified && pilot.enabled===true && pilot.mode==='autonomous';
const agentStatus=!present?'暂无模型记录':!identified?'模型状态待核实':auto?'自主模式已启用':
  pilot.enabled===false?'自主模式未启用':'运行模式待核实';
function pilotView(id) {
  const row=identified?get(pilot.games,id):null;
  if (!row) return null;
  if (row.reason==='ledger' && row.outcome==='review') return {outcome:'计数异常，已隔离',tone:'attention'};
  const at=utc(row.at);
  const {rounds,used,submitted,confirmed}=row;
  const counts=[rounds,used,submitted,confirmed].every(numeric) && budget!==null &&
    confirmed<=submitted && submitted<=used+2 && used<=budget;
  const hasRound=counts && rounds>0 && at>0;
  const validResult=hasRound && (!['changed','unchanged','submitted'].includes(row.outcome) || submitted>0)
    && (row.outcome!=='changed' || confirmed>0);
  return {at,counts,rounds:counts?rounds:null,used:counts?used:null,submitted:counts?submitted:null,
    confirmed:counts?confirmed:null,
    fact:hasRound?facts.get(row.fact)??'线索待核':'—',
    decision:hasRound?proposals.get(row.decision)??'无可核实提议':'—',
    outcome:!counts?'计数待核实':!rounds?'尚无轮次':validResult?results.get(row.outcome)??'结果待核':'结果待核',
    reason:hasRound?reasons.get(row.reason)??'':'',
    tone:!validResult?'neutral':row.outcome==='changed'?'ok':
      ['technical','unavailable','mismatch','review','guard','held','budget','unchanged'].includes(row.outcome)?'attention':'neutral'};
}
const entryStatus=new Map([['submitted','协议按钮操作已发送'],['unconfirmed','协议按钮操作未确认']]);
const byId=id=>games.find(g=>g.id===id);
const roster=data.device?.unavailable?null:data.device?.apps;
const inventoryAt=when(data.device?.at);
const focus=data.focus,step=focus?.state;
const focusTitle=byId(step?.game);
const posted=when(step?.at);
const enabled=focus && !focus.unavailable && Array.isArray(focus.selected) && games.every(g=>focus.selected.includes(g.id));
const okCount=n=>Number.isSafeInteger(n) && n>=0 && n<=96;
for (const g of games) {
  g.logo=selectedLogo(g.id,art);
  g.photo=panelPhoto(data,g.id);
  g.pilot=pilotView(g.id);
  g.entry=entryStatus.get(get(data.entry,g.id)?.terms);
  const app=get(roster,g.id);
  const version=typeof app?.version==='string' && /^\d+(?:\.\d+)*$/.test(app.version) && app.version.length<=48 ? app.version:null;
  const installed=version && app?.playInstalled===true;
  const missing=app?.playInstalled===false && app.version===null;
  const other=app?.playInstalled===false && version;
  g.installed=Boolean(installed);
  g.install=installed?'已安装':other?'已装 · 来源待核':missing?'未安装':'未确认';
  g.source=installed?'Google Play':other?'非 Google Play':missing?'最近一次盘点':'等待盘点核验';
  g.version=version;
  g.tone=installed?'ok':other?'attention':'neutral';
  const c=get(data.coverage,g.id);
  const complete=c && [c.checks,c.withFrame,c.stable].every(okCount) && c.stable<=c.withFrame && c.withFrame<=c.checks;
  const counts=complete ? [c.checks,c.withFrame,c.stable] : !c && Array.isArray(data.coverage)?[0,0,0]:[null,null,null];
  g.counts=counts;
  const indicators=new Map([['album','相册'],['workshop','工坊'],['generator','生产器'],['cooldown','冷却'],
    ['orders','订单'],['season','赛季'],['milestone','阶段目标'],['timer','倒计时']]);
  g.features=[...indicators].filter(([k])=>Array.isArray(c?.features)&&c.features.includes(k)).map(([,v])=>v).join('、');
  const observedAt=when(c?.at);
  const same=enabled && focusTitle?.id===g.id && posted>0;
  const marked=enabled && Array.isArray(focus.reserved) && focus.reserved.includes(g.id);
  const blocked=['screen-guard','cost-or-guard','energy-hint'].includes(c?.last);
  const state=phases.get(c?.last);
  const activeCue=state && String(c?.last).startsWith('hint-') && counts[2]>0;
  g.paused=blocked;
  g.guard=c?.last==='screen-guard'?guardView(c.guard):null;
  g.context=counts[1]?'游戏画面':counts[0]?'前台检查':installed?'安装盘点':'设备盘点';
  g.detail=g.guard?'安全暂停 · '+g.guard.tag:blocked?state:activeCue?'稳定提示 · '+state:
    state && !state.endsWith('提示')?state:counts[1]?'已取得画面':counts[0]?'已检查':installed?'已安装 · 待查首屏':'尚无检查记录';
  g.signal=blocked?'attention':activeCue?'ok':'neutral';
  if (c?.last==='unclassified') {
    const readings=new Map([['empty','两路均未读出文字'],['partial','仅一路读出文字'],
      ['advance','疑似开始或继续提示'],['no-cue','未匹配已知提示'],['mixed','多种玩法提示同时出现']]);
    g.detail=readings.get(c.reading)||'画面未分类';
    g.signal='attention';
  }
  g.checkAt=observedAt || inventoryAt;
  g.next=g.guard?.next || nextCheck.get(c?.last) || (activeCue?
    '先查看提示指向的区域，核对目标和资源消耗。仅凭提示无法认定操作免费。':
    counts[0]?'复核前台与画面质量，再判断是否有清晰的游戏提示。':
    installed?'核对前台应用并检查首屏，确认是否有登录、协议或资源下载提示。':
    missing?'先核对 Google Play 上的应用和发行方，确认可免费安装。':
    '核对设备安装记录、版本与来源，再安排首屏检查。');
  const current=same && posted>=observedAt && stages.has(step.stage) && !(present && step.stage==='manual-review');
  if (current && !blocked && !installed && storeStages.has(step.stage)) {
    g.context='商店初审';
    g.detail='商店初审 · '+(details.get(step.detail) || (step.stage==='opening'?'已请求打开详情页':'待复核'));
    g.signal='attention';
    g.checkAt=posted;
    g.next=['blocked-subscription','blocked-account','blocked-payment','blocked-disclosure','blocked-safety','sensitive'].includes(step.detail)?
      '先由本人查看商店提示。暂不登录、同意协议、订阅或付费。':
      '核对商店前台、应用名称、发行方和免费安装入口。商店页面不能证明已安装。';
  } else if (!installed && !blocked && ((current && installStages.has(step.stage)) || (marked && !observedAt))) {
    g.context='安装核验';
    g.detail=current && installStages.has(step.stage)?stages.get(step.stage):'安装结果待复核';
    g.checkAt=current?posted:0;
    g.next='重新盘点应用来源与版本。核实已有请求的结果前，暂不重复安装。';
  } else if (current && !blocked && !storeStages.has(step.stage) && !installStages.has(step.stage)
      && (!['blocked','observed','loading'].includes(step.stage) || !c)) {
    g.detail=stages.get(step.stage)+(details.has(step.detail)?' · '+details.get(step.detail):'');
    g.checkAt=posted;
    g.context=['check-screen','check-app','observed','blocked','loading'].includes(step.stage)?'游戏检查':'设备检查';
    g.signal=['blocked','check-source','no-space','check-device','check-app'].includes(step.stage)?'attention':'neutral';
    g.next=['games-profile','google-service','permissions','sensitive'].includes(step.detail)?
      '请本人查看系统窗口，按自己的选择处理，返回目标游戏后再观察。此时没有截取系统界面。':
      ['no-space','check-storage'].includes(step.stage)?'核实剩余空间，确认安装及资源下载所需容量。':
      step.stage==='check-source'?'先核对应用是否由 Google Play 安装，再校验版本。':
      '先复核设备状态与游戏前台，再检查首屏。';
  }
  if (enabled && missing && Array.isArray(focus.unsupported) && focus.unsupported.includes(g.id)) {
    g.install='设备不兼容';
    g.source='Google Play 提示';
    g.tone='attention';
    g.context='商店兼容性';
    g.detail='本机不可安装';
    g.signal='attention';
    g.next='未能在这台设备上安装，暂无实机记录。';
  }
  if (!counts[2]) g.features='';
}
const total=k=>games.every(g=>g.counts[k]!=null)?games.reduce((sum,g)=>sum+g.counts[k],0):'—';
const invKnown=Array.isArray(roster);
const installed=invKnown?games.filter(g=>g.installed).length:'—';

const paused=games.filter(g=>g.paused).length;
// Recalculate the links from the source records. Never interpolate supplied
// free text or an unverified "session" object, even from an offline snapshot.
const session=identified?timeline(data):null;
const latest=session?.latest;
const evidenceAt=latest?Math.max(...[latest.sourceAt,latest.board?.at,latest.hand?.at,latest.batch?.at,
  latest.model?.at,latest.reservedAt,latest.submittedAt,latest.effect?.at].map(utc)):0;
const stageName=new Map(Object.entries({measured:'完成测量',animation:'有引导动画',tracked:'轨迹稳定',
  ready:'画面核验通过',decoration:'背景读数待核',guard:'敏感提示待核',grid:'格线待核',motion:'轨迹待核',
  pair:'相邻物品待核',prompt:'教学文字待核','prompt-changed':'提示发生变化',foreground:'前台待核',
  calibration:'像素比对待核',conflict:'两次测量不符',outside:'棋盘外有变化',timeout:'本轮时间不足',
  'source-clear-target-changed':'源格腾空，目标已变','same-pair':'仍是原来一对',obscured:'棋盘被遮挡',uncertain:'变化未能确认'}));
function visualBudget() {
  const b=data.advisor?.budget;
  if(b?.limitMicros!==30000000 || ![b.spentMicros,b.reservedMicros,b.availableMicros,b.requests]
    .every(v=>Number.isSafeInteger(v) && v>=0) || b.requests>3000 ||
    b.spentMicros+b.reservedMicros+b.availableMicros!==b.limitMicros)return '';
  const yuan=v=>(v/1000000).toFixed(2);
  return '<p>百炼 · 共 '+b.requests+' 次调用　累计记账 '+yuan(b.spentMicros)+' 元'+
    (b.reservedMicros?'　已预留 '+yuan(b.reservedMicros)+' 元':'')+'　预算余额 '+yuan(b.availableMicros)+' 元</p>';
}
function preflightNote(p){
  if(!p)return '';
  if(!p.fixed)return '发送前核对了 '+p.reads+' 帧，未找到固定区域一致的画面。没有拖动。';
  return '发送前核对了 '+p.reads+' 帧，其中 '+p.fixed+' 帧的固定区域一致，暗色动画仍有差异。没有拖动。';
}
function episode(s) {
  if(!s)return '';
  const label=r=>r?stageName.get(r.stage)??'待核实':'暂无记录';
  const time=t=>{
    if(!utc(t))return '—';
    const local=new Date(utc(t)+8*3600e3).toISOString();
    return '<span>'+local.slice(5,10).replace('-','/')+'</span> <span>'+local.slice(11,19)+'</span>';
  };
  const step=(name,what,t,done)=>'<li class="'+(!t?'pending':done?'done':'hold')+'"><small>'+name+
    '</small><b>'+what+'</b><time>'+time(t)+'</time></li>';
  const video=data.handTrace?.motion;
  const motion=s.hand && ['animation','tracked'].includes(s.hand.stage) && video &&
    Number.isInteger(video.frames) && video.frames>=40 && video.frames<=360 &&
    [-1,1].includes(video.direction) && Array.isArray(video.votes) && video.votes.length>=2 &&
    video.votes.length<=5 && video.votes.every(row=>Array.isArray(row) && row[0]===video.direction);
  const submitted=s.submittedAt?'已提交':s.reservedAt?'仅有预留记录':s.preflight?'复核未通过':'无提交回执';
  const title=s.effect?.stage==='source-clear-target-changed'?'已核实两格变化':s.effect?'效果待核实':
    s.submittedAt?'已提交，等待复核':s.reservedAt?'提交结果未确认':s.model?'已作决定，未提交':'已识别棋盘';
  return '<section class="shell session"><div class="modelbar"><div><h3>Tasty Travels · '+title+'</h3></div><small>本次教学记录</small></div><ol>'+
    step('百炼场景','识别为棋盘',s.sourceAt,true)+
    step('棋盘结构',label(s.board),s.board?.at,s.board?.stage==='measured')+
    step('引导手势',motion?video.frames+' 帧 · '+video.votes.length+' 次向'+(video.direction===1?'右':'左'):label(s.hand),s.hand?.at,motion)+
    step('独立复核',label(s.batch),s.batch?.at,s.batch?.stage==='ready')+
    step('模型选择',s.model?.decision==='merge'?'提议合成':s.model?'暂不操作':'暂无决定',s.model?.at,s.model?.decision==='merge')+
    step('设备回执',submitted,s.submittedAt||s.reservedAt||s.preflight?.at,!!s.submittedAt)+
    step('操作后复核',label(s.effect),s.effect?.at,s.effect?.stage==='source-clear-target-changed')+'</ol>'+
    '<p class="note">'+(preflightNote(s.preflight)||'仅展示能逐步追溯至同一条分类回执的记录。')+'手势方向来自游戏引导。物品等级和资源变化需另行核实。'+
    (session.previous?'上一轮的测量未计入本轮。':'')+'</p></section>';
}
const noticeTime=g=>{
  const n=get(data.notices,g.id);
  return n?.stage==='measured' && g.pilot?.at && utc(n.sourceAt)===g.pilot.at &&
    utc(n.at)>=g.pilot.at && utc(n.at)-g.pilot.at<22*60000?utc(n.at):0;
};
const trail=auto?cleaned(data.experience).filter(r=>utc(r.at) && byId(r.game)?.installed):[];
const last=Math.max(utc(trail.at(-1)?.at),posted,inventoryAt,refreshed,evidenceAt,...games.flatMap(g=>[g.checkAt,g.pilot?.at||0,noticeTime(g)]));
function handSummary(){
  const m=data.handTrace?.motion;
  if(!latest?.hand || !['tracked','animation'].includes(latest.hand.stage) ||
    !m || ![-1,1].includes(m.direction) || !Array.isArray(m.votes) ||
    m.votes.length<2 || m.votes.length>5 || !m.votes.every(v=>Array.isArray(v) && v[0]===m.direction) ||
    !Number.isInteger(m.frames) || m.frames<40 || m.frames>360)return '';
  return '引导手势在 '+m.frames+' 帧中出现 '+m.votes.length+' 次，均向'+(m.direction===1?'右':'左')+'拖动。';
}
function reading(g) {
  const a=g.pilot;
  const raw=identified && a?.counts && a.at?get(pilot.games,g.id):null;
  if(g.install==='设备不兼容')return ['这台云手机无法安装','没有进入游戏，暂无游玩和活动记录。'];
  if(!g.installed)return [g.install,g.detail+'。'];
  if(raw?.intro && raw.outcome==='guard' && raw.fact==='blocked' && !a.submitted) {
    const why=new Map([
      ['geometry','按钮位置和上次核实的区域不符。'],['label','两次全屏识别没有找到同一处明确的开始按钮。'],
      ['layout','正文不足以确认这是普通条款和隐私声明。'],['button','局部放大后仍不能确认唯一按钮文字。'],
      ['choice','仍有其他选择或需要单独确认的提示。'],['price','未能排除价格或资源消耗。'],
      ['moved','复核时按钮已经变化。'],['scene','按钮附近的画面变化较大，需排除弹窗。'],
      ['unavailable','未能完成双帧检查。'],['foreground','未确认游戏前台或设备空闲。'],
      ['time','本轮剩余时间不足以核实新画面。']
    ]).get(raw.intro);
    const detail=raw.intro==='price'?new Map([
      ['near-number','按钮附近读到数字，尚未确认用途。'],
      ['version-position','数字与版本号相似，位置或清晰度仍不符合要求。'],
      ['version-context','版本号附近还有其他数字或币种标记。'],
      ['decimal-value','读到了无法确认为版本号的小数。'],
      ['mark-context','货币符号附近仍有疑点。'],
      ['charge-unit','发现币种或收费文字。'],['charge-label','发现可能涉及消费或资源的文字。']
    ]).get(raw.introNote):null;
    if(g.id==='foodstars' && raw.intro==='price' && raw.introNote==='charge-unit' &&
       Array.isArray(raw.unit) && raw.unit[0]===1 && raw.unit[3]===0 && raw.unit[4]===1)
      return ['开始页待核实',[20,29].includes(raw.unit.length)?
        '数字所在区域不完整，无法排除消耗。已跳过 Play，继续观察其他游戏。':
        raw.unit[10]>0?'疑似币种符号和数字位置接近，未点 Play。':
        raw.unit[10]===0?'疑似币种符号与附近数字未形成明确金额，继续核实。未点 Play。':
        '按钮外疑似币种符号，附近有数字，未点 Play。'];
    if(why && ['foodstars','gossip'].includes(g.id))
      return [g.id==='foodstars'?'开始页待核实':'隐私说明页待核实',(detail||why)+'本轮没有点击。'];
  }
  if(g.id==='gossip' && raw?.intro && a.submitted>0 && raw.intro==='sent' && raw.fact==='terms' &&
      raw.outcome==='submitted')return ['已发送协议操作','等待核对下一页。协议和账号画面不留图。'];
  if(raw?.intro==='unverified' && raw.outcome==='review' && raw.surface) {
    const s=raw.surface;
    const label=new Map([['dark','两次采样均近乎黑屏'],['light','两次采样均近乎白屏'],
      ['flat','两次采样均接近纯色'],['detail','画面有细节，尚未识别引导'],['unclear','画面仍待确认']]).get(s.kind);
    if(g.id==='gossip' && s.kind==='light' && s.fixed && s.returned &&
       ['launcher-blank','secondary-blank','details'].includes(s.inspected)){
      const kind=new Map([['plain','中央近乎纯白'],['faint','中央颜色很浅'],['edges','深色像素只在边缘'],
        ['muted','中央对比度偏低'],['sparse','中央有少量深色像素'],['content','中央有明显内容']]).get(s.tone);
      const detail=kind && ['launcher','secondary'].includes(s.owner)?
        (s.owner==='launcher'?'游戏启动窗口':'与启动入口不同的窗口')+'，'+kind+'。':'画面并非全白，尚未辨认内容。';
      const what=s.inspected==='details'?detail:
        s.inspected==='launcher-blank'?'当前是游戏启动窗口，画面中央全白。':'前台与游戏启动窗口不同，画面中央全白。';
      return ['切回后仍未识别到游戏',what+'三次采样一致，未重复点击协议。'];
    }
    if(label)return [label,(s.returned?'已从其他游戏切回。':'')+
      (s.fixed?'两次实拍完全相同。':'两次截图的文件摘要不同。')+'没有重复操作，也未外发画面。'];
  }
  if(g.id==='gossip' && a.submitted===1 && a.used===0) {
    if(raw?.intro==='same')return ['仍在协议页','协议操作已发出一次，不会重试。'];
    if(raw?.intro==='unverified')return ['协议已提交，下一页待核实','继续在服务器本地观察，等待识别游戏内提示。'];
    if(raw?.intro==='departed' && a.confirmed===1)
      return ['已离开协议页',raw.fact==='loading'?'正在加载，尚未确认开始游玩。':
        raw.fact==='google-login'?'看到登录提示，未记录账号画面。':'看到了游戏内提示，尚未确认完成新手引导。'];
  }
  if(g.id==='foodstars' && raw?.intro && a.used===1) {
    if(raw.intro==='sent' && raw.outcome==='submitted' && a.submitted===1)
      return ['已发送 Play 操作','设备已收到一次操作，等待核对游戏内画面。'];
    if(raw.intro==='departed' && raw.outcome==='changed' && a.confirmed===1)
      return ['已进入游戏','连续两次看到游戏内引导。尚未确认新手引导完成。'];
    if(raw.intro==='same')return ['仍在开始页','操作后仍读到 Play，未重复点击。'];
    if(raw.intro==='unverified')return ['等待核实游戏进度','操作后尚未看到明确的游戏内引导。'];
  }
  if(raw?.outcome==='changed' && a.confirmed>0 && a.submitted>0)
    return ['操作后画面已变化',g.id==='tasty' && latest?.effect?.stage==='source-clear-target-changed'?
      '原格已腾空，目标格发生变化。还需确认物品等级和资源变化。':'设备已收到操作，后续画面发生变化。游戏进度还需核对。'];
  if(raw && ['submitted','pending','unchanged','review','budget','held'].includes(raw.outcome))
    return [a.outcome,[a.reason,a.decision].filter(Boolean).join('，')+'。'];
  if(g.id==='tasty' && latest && (!raw || Math.abs(utc(latest.sourceAt)-a.at)<=10000 || evidenceAt>=a.at)){
    if(latest.submittedAt)return ['已发送合成动作',latest.effect?'合成结果还需核实。':'等待下一轮核对两个格子的变化。'];
    if(latest.reservedAt)return ['等待设备回执','服务器已预留一次操作，尚未确认是否发送成功。'];
    if(latest.preflight)return ['未执行合成',preflightNote(latest.preflight)];
    if(latest.model)return ['已识别引导','服务器没有发出合成动作。'];
    const desc=handSummary();
    return [desc?'出现合成引导':'已进入棋盘',desc+(latest.batch?.stage==='decoration'?
      '棋盘外的读数仍待确认，尚未执行合成。':latest.batch && latest.batch.stage!=='ready'?
      (stageName.get(latest.batch.stage)??'本轮待核实')+'，尚未操作。':'还在核对棋盘和操作目标。')];
  }
  if(raw?.outcome==='guard'){
    if(raw.reason==='data')return ['停在隐私说明页','画面提到个人数据收集。还不能确认是否有可选授权，本轮没有点击。'];
    if(raw.reason==='purchase'){
      const m=raw.barrier?.notice;
      const play=m?.probes?.length===3 && m.probes.every(x=>x?.[0]===8 && x[1]>=85 && x[2]===1 && x[5]===1);
      const n=get(data.notices,g.id);
      const near=play && n?.sourceAt===raw.at && n.stage==='measured' && n.sameRegion &&
        n.frames?.length===2 && n.frames.every(f=>f?.marks?.relation==='near' && f.button?.length===4 &&
          f.button.every(x=>x.choice==='play' && x.conf>=80));
      return play?['停在 Play 按钮前',near?'两次都读到 Play。按钮附近出现疑似货币符号，未确认是否免费，暂未点击。':
        '已读到 Play，页面上还有疑似付费提示，本轮没有点击。']:
        ['疑似付费提示','还不能确认操作是否免费，本轮没有点击。'];
    }
    return [a.reason||a.fact,'服务器未能确认这一步可以安全执行，本轮没有点击。'];
  }
  if(raw)return [a.outcome,[a.fact,a.decision,a.reason].filter(Boolean).join('，')+'。'];
  return [g.detail,g.features?'实机记录曾出现'+g.features+'提示。':g.next];
}
const shortTime=t=>fmt(t).slice(0,9)===fmt(last).slice(0,9)?fmt(t).slice(-5):fmt(t);
const kinds=new Map(Object.entries({
  'scene-board':'识别到棋盘','scene-story':'识别到剧情画面','scene-event':'画面疑似活动页，时间未确认',
  'board-measured':'已核对棋盘布局','motion-right':'引导手势重复向右拖动','motion-left':'引导手势重复向左拖动',
  'no-action':'本轮未识别到可执行操作','paid-guard':'疑似付费提示，未操作','terms-guard':'隐私或协议提示，未操作',
  'entry-guard':'入口待核实，未操作','study-held':'独立复核未通过，未执行合成','proposal-merge':'模型建议合成，尚需核对发送结果',
  'preflight-miss':'发送前核对未通过，未拖动',
  'display-light':'两次采样均近乎白屏','display-dark':'两次采样均近乎黑屏',
  'return-light':'切回游戏后两帧均近乎白屏','return-dark':'切回游戏后两帧均近乎黑屏',
  'post-cells':'原格腾空，目标格变化','post-changed':'操作后画面变化','post-unknown':'后续画面无法核实',
  'post-same':'操作后未确认变化','pending':'已预留操作，发送结果待核实',
  'sent-merge':'设备已收到合成动作','sent-story':'设备已收到剧情操作','sent-terms':'设备已收到协议操作',
  'sent-google-login':'设备已收到登录操作','sent-play':'设备已收到开始操作'
}));
function describe(r) {
  if(r.kind!=='hint-event')return kinds.get(r.kind)??'两帧都出现'+phases.get(r.kind);
  const c=r.countdown;
  if(!c)return '两帧都有活动相关提示，时间未确认';
  const title={event:'活动',album:'相册活动',season:'赛季活动',workshop:'工坊活动',milestone:'阶段目标'}[c.topic];
  const when={start:'距开始',end:'距结束',left:'剩余'}[c.phase];
  let left=c.seconds;
  const parts=[];
  for(const [u,s] of [[86400,'天'],[3600,'小时'],[60,'分'],[1,'秒']]){
    if(u<c.unit)break;
    if(left>=u || u===c.unit)parts.push(Math.floor(left/u)+' '+s);
    left%=u;
  }
  return title+'提示，当时显示'+when+' '+parts.join(' ');
}
function activity(g) {
  const records=trail.filter(r=>r.game===g.id && ['hint-event','scene-event'].includes(r.kind));
  const row=records.findLast(r=>r.countdown)??records.at(-1);
  return row?fmt(utc(row.at))+'，'+describe(row)+'。':'';
}
function historyBlock() {
  if(!trail.length)return '';
  const list=trail.slice().reverse().map(r=>{
    const g=byId(r.game);
    const when=shortTime(utc(r.at))+':'+r.at.slice(17,19);
    return '<li><time datetime="'+r.at+'">'+when+'</time><b>'+(g.cn||g.name)+'</b><span>'+describe(r)+'</span></li>';
  });
  const more=list.length>5?'<details><summary><span>查看更早的 '+(list.length-5)+' 条记录</span><span>收起早期记录</span></summary><ol>'+list.slice(5).join('')+'</ol></details>':'';
  return '<section class="list log"><h2>实机时间线</h2><ol>'+list.slice(0,5).join('')+'</ol>'+more+'</section>';
}
function visionPanel(){
  const list=data.visualReview;
  if(!auto || !byId('tasty').installed || list?.mode!=='shadow' || !Array.isArray(list.trials) ||
    list.limit!==3 || !list.trials.length || list.trials.length>3 || list.unavailable)return '';
  const reasons={
    samples:'没有取得三张连续的引导画面。',mask:'脱敏检查未通过，没有把这一组图片交给模型。',
    obscured:'同一次手势中没有凑齐三张能看清物品的画面，本轮没有调用视觉模型。',focus:'前台游戏发生变化。',timing:'可用时间不足。',pending:'正在等候返回结果。',request:'未收到可核验的模型回执。'
  };
  const desc={matched:'与引导一致',reversed:'起点和终点相反',different:'选中了其他格子',
    'off-grid':'落点不明确',wait:'需要更多画面',abstained:'建议暂不操作',invalid:'回答不符合约定'};
  const coords=pair=>'第 '+pair[0][0]+' 行第 '+pair[0][1]+' 格到'+
    (pair[1][0]===pair[0][0]?'':'第 '+pair[1][0]+' 行')+'第 '+pair[1][1]+' 格';
  const rows=[];
  const seen=new Set();
  for(const item of list.trials){
    if(!utc(item?.traceAt) || !utc(item?.at) || item.at<item.traceAt || seen.has(item.traceAt))return '';
    seen.add(item.traceAt);
    const time=fmt(utc(item.at));
    const scan=item.sampling;
    const coverage=scan && [1,2].includes(scan.sweeps) && Number.isSafeInteger(scan.examined) &&
      scan.examined>0 && scan.examined<=scan.sweeps*15 && Number.isSafeInteger(scan.clear) &&
      scan.clear>=0 && scan.clear<=Math.min(scan.sweeps*3,scan.examined)?
      '<small>本地检查 '+scan.examined+' 帧，'+scan.clear+' 帧能看清两个物品。</small>':'';
    if(item.stage!=='complete'){
      if(!Object.hasOwn(reasons,item.stage))return '';
      rows.push('<li><time>'+time+'</time><strong>本轮未评分</strong><span>'+reasons[item.stage]+coverage+'</span></li>');
      continue;
    }
    try {
      const trial=checkedTrial(item);
      if(trial.traceAt===data.handTrace?.at){
        const check=referenceFor(data.boardStudy,data.handTrace);
        if(check.studyAt!==trial.studyAt || check.sourceAt!==trial.sourceAt ||
          check.frames!==trial.frames || check.votes!==trial.votes ||
          JSON.stringify(check.expected)!==JSON.stringify(trial.expected))return '';
      }
      const guess=trial.predicted?'模型选择'+coords(trial.predicted)+'。':'';
      const actual='实机引导为'+coords(trial.expected)+'。';
      const control=trial.control?'<small>同图对照 · 本地手势识别'+desc[trial.control.verdict]+
        (trial.control.predicted && trial.control.verdict!=='matched'?'，选择'+coords(trial.control.predicted):'')+
        ' · '+trial.control.ms+' 毫秒</small>':'';
      rows.push('<li><time>'+time+'</time><strong>'+desc[trial.verdict]+'</strong><span>'+guess+
        (trial.verdict==='matched'?'':actual)+'<small>'+trial.frames+' 帧 · '+trial.votes+' 次同向手势 · 模型用时 '+
        (trial.ms/1000).toFixed(2)+' 秒 · 账本记入 '+(trial.feeMicros/1000000).toFixed(2)+' 元</small>'+control+coverage+'</span></li>');
    } catch {return '';}
  }
  return '<section class="list log vision"><h2>Tasty Travels · 视觉模型判断</h2><p>Qwen3-VL-Plus 根据三张脱敏画面判断拖动方向。服务器用同一段实机录屏核对，没有按这个建议操作手机。</p><ol>'+
    rows.reverse().join('')+'</ol></section>';
}
function credits(p,g) {
  const sent=g.id==='tasty' && p.scene==='board' && latest?.submittedAt;
  const caption=p.after?' · 合成操作后':sent && utc(p.at)<utc(sent)?' · 合成操作前':'';
  return '云手机实拍 · '+shortTime(utc(p.at))+' · 已脱敏'+caption;
}
function card(g) {
  const p=g.photo;
  const [state,copy]=p?.scene==='event' && utc(p.recordedAt)>=(g.pilot?.at||0)-10000?
    ['发现活动倒计时','两次画面中的活动提示和时间读数相符。活动名称还需确认。']:reading(g);
  const title=g.cn?g.cn:g.name;
  const at=Math.max(utc(p?.recordedAt),noticeTime(g),g.id==='tasty' && latest?evidenceAt:0,g.pilot?.at||g.checkAt);
  const logo=g.logo?'<img class="logo" width="48" height="48" src="'+g.logo+'" alt="">':'';
  const time=at?shortTime(at):'';
  const label=g.install==='设备不兼容'?'未安装':g.pilot?.at?'最近观察 '+time:g.install;
  const caption=p?credits(p,g):'';
  const illustration=p?'<figure class="lead"><button type="button" class="shot" popovertarget="images-'+g.id+'" aria-label="放大查看 '+title+' 实机截图"><img alt="'+title+' 云手机'+(p.scene==='event'?'活动':'棋盘')+'局部" src="'+p.src+'"></button><figcaption>'+caption+
     '</figcaption></figure><div class="gallery" id="images-'+g.id+'" popover="auto" aria-label="'+title+' 实机截图"><div class="gallerytop"><strong>'+title+'</strong><button type="button" popovertarget="images-'+g.id+'" popovertargetaction="hide">关闭</button></div><figure><img src="'+p.src+'" alt="实机画面"><figcaption>'+caption+'</figcaption></figure></div>':'';
  const action=g.pilot?.counts?'已发送 '+g.pilot.submitted+' 次操作，确认 '+g.pilot.confirmed+' 次画面变化。':'';
  const step=latest?.batch?.stage==='ready'?'棋盘和引导已通过独立检查。':'';
  const event=activity(g);
  const progress=action+(g.id==='tasty' && p?.scene==='board'?step:'');
  const record=p?'<div class="trace">'+(progress?'<h4>游玩进度</h4><p>'+progress+'</p>':'')+
    '<h4>游戏内活动</h4><p>'+(event||'本次画面未能确认活动名称或排期。')+'</p></div>':
    (event?'<p class="summary">'+event+'</p>':'');
  return '<article id="'+g.id+'" class="game '+(p?'real':'textonly')+'">'+
    '<div class="identity">'+logo+'<div><h2>'+title+'</h2><small>'+[g.cn?g.name:'',label].filter(Boolean).join(' · ')+'</small></div></div>'+
    illustration+'<div class="body"><h3>'+state+'</h3><p class="summary">'+copy+'</p>'+record+'</div>'+
    (p?'<div class="links"><button type="button" popovertarget="images-'+g.id+'">放大实机截图</button></div>':'')+'</article>';
}
const ordered=['tasty','gossip','foodstars','travel'].map(byId).sort((a,b)=>Number(!!b.photo)-Number(!!a.photo));
const rows=ordered.map(g=>{
  const a=g.pilot;
  const view=[a?.fact,a?.decision,a?.outcome,a?.reason].filter(Boolean).join(' · ');
  const status=[g.install,g.version?'v'+esc(g.version):'',g.features?'实机记录曾出现'+g.features+'提示。':''].filter(Boolean).join(' · ');
  return '<div class="record"><b>'+g.name+'</b><span>'+status+'</span>'+
    '<span>'+(a?.counts?'共 '+a.rounds+' 轮，已发送 '+a.submitted+' 次，确认画面变化 '+a.confirmed+' 次。免费引导 '+a.used+' / '+budget+' 步。':'')+
    (view||g.detail)+(g.entry?'。此前单独授权的'+g.entry+'。':'')+'</span></div>';
}).join('');
const countPhotos=ordered.filter(g=>g.photo).length;
const day=last?fmt(last,true):'等待设备回执';
const html=`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
<title>GameRader · 云手机游玩实录</title>
<style>
*{box-sizing:border-box}
:root{font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;color:#192228;background:#fafaf8;line-height:1.64;--muted:#59676e;--line:#dfe4e3;--ink:#173630;--link:#096458;font-variant-numeric:tabular-nums}
body,figure,p,h1,h2,h3,h4,ol,ul{margin:0}ul,ol{list-style:none;padding:0}
body{overflow-wrap:anywhere}main{width:min(1070px,91%);margin:0 auto;padding:30px 0}
a,button{font:inherit;cursor:pointer;color:var(--link);text-underline-offset:4px;text-decoration-thickness:1px}
button{display:inline-block;color:var(--link);border:0;padding:0;background:none;text-align:left}
a:hover,button:hover,summary:hover{color:#083b34;text-decoration:underline}a:focus-visible,button:focus-visible,summary:focus-visible{outline:3px solid #167c70;outline-offset:3px}
header{display:flex;align-items:end;justify-content:space-between;flex-wrap:wrap;gap:12px;margin:0 0 26px}
.brand{font:650 15px/1.5 -apple-system,BlinkMacSystemFont,sans-serif;letter-spacing:-.2px;color:var(--link)}
h1{font-size:31px;letter-spacing:-1px;line-height:1.35;margin:4px 0 0;font-weight:660}
header p{text-align:right;font-size:14px;color:var(--muted)}header p span{display:block;font-size:13px;margin-top:3px}

.game{display:grid;grid-template-columns:38% minmax(0,1fr);grid-template-rows:max-content 1fr auto;grid-template-areas:"lead identity" "lead body" "lead links";gap:14px 22px;background:white;border:1px solid var(--line);padding:21px;border-radius:16px;min-width:0;align-items:start}

.identity{grid-area:identity;display:flex;align-items:center;gap:12px;min-width:0}
.logo{display:block;border-radius:11px;object-fit:contain;flex:none}
h2{font-size:22px;line-height:1.28;font-weight:660;letter-spacing:-.6px}
small,figcaption{color:var(--muted);font-size:12px;line-height:1.55}.identity small{display:block;margin-top:4px;font-size:13px}
.lead{grid-area:lead;align-self:start;text-align:center;min-width:0}
.shot{display:block;width:100%;cursor:zoom-in}.shot img{width:100%;height:auto;display:block;border-radius:9px}
.lead figcaption{margin-top:9px;font-size:12px}
.body{grid-area:body;font-size:14px;line-height:1.7}
h3{font-size:17px;font-weight:650;line-height:1.5;letter-spacing:-.15px;margin:3px 0 5px}
.summary{font-size:15px;color:#313f46}
.links{grid-area:links;display:flex;gap:6px 16px;align-items:center;align-self:end;flex-wrap:wrap;font-size:13px;line-height:1.8}
.links a,.links button{text-decoration:underline;text-underline-offset:3px;text-decoration-color:#7ca99e}
.real{grid-template-columns:51% minmax(0,1fr);align-content:start}
.real .lead{align-self:center}.real .shot img{background:#191b1c}
.gallery{padding:18px 22px 22px;color:inherit;border:0;border-radius:13px;max-height:94vh;width:fit-content;max-width:min(95vw,1220px);overscroll-behavior:contain}
.gallery::backdrop{background:rgba(11,17,19,.75)}
.gallerytop{display:flex;align-items:baseline;justify-content:space-between;margin:0 0 12px;background:white;position:sticky;top:-18px;padding:10px 0}
.foot,details{font-size:13px;color:var(--muted)}.foot{margin:19px 0}.foot span{margin-right:12px}
details{border-top:1px solid var(--line);padding-top:16px}
summary{cursor:pointer;list-style:none;width:fit-content;color:var(--link);font-weight:550;font-size:14px}
summary::-webkit-details-marker{display:none}
summary span:last-child,details[open] summary span:first-child{display:none}details[open] summary span:last-child{display:inline}
.details{padding:20px 0}.record{display:grid;grid-template-columns:15% 21% 1fr;gap:12px;padding:12px 0;border-bottom:1px solid var(--line);font-size:14px}
.record b,h3{color:#152d29}.details>p{margin-bottom:8px}.session{margin-top:22px}
.modelbar{display:flex;align-items:baseline;gap:5px 12px;flex-wrap:wrap}
.session ol{margin:10px 0;display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:16px;line-height:1.55}
.session li b,.session time{display:block;font-weight:500}.session b{color:#1e3641}.session time{font-size:12px}
@media(max-width:1220px){.game{padding:17px;gap:12px 17px}.real{grid-template-columns:46% minmax(0,1fr)}.grid{gap:16px}h2{font-size:20px}.identity small{font-size:12px}.summary{font-size:14px}.logo{width:43px;height:43px}}

.log li{display:grid;grid-template-columns:160px 168px minmax(0,1fr);gap:10px 16px;border-top:1px solid var(--line);padding:10px 0;font-size:14px}
.vision p{font-size:14px;color:var(--muted);margin-bottom:12px}.vision small{display:block;margin-top:4px}.log time{color:var(--muted);font-size:13px}.log b{font-weight:550}.log details{padding:10px 0}.log summary{margin-bottom:8px}
@media(max-width:730px){.log li{grid-template-columns:auto minmax(0,1fr);gap:3px 12px}.log li span{grid-column:1/-1}}
.game{gap:22px 34px;padding:25px 30px 25px 25px}
.game.real{grid-template-columns:min(44%,432px) minmax(0,1fr);align-items:start}
.real .identity{padding-top:12px}.real .body{font-size:16px}.real .summary{font-size:16px}
.real h2{font-size:26px}.real h3{font-size:20px}
.real .links{padding-bottom:26px}.trace{border-top:1px solid var(--line);margin-top:20px}
.trace h4{margin:16px 0 4px;font-size:15px;color:var(--muted);font-weight:500}
.trace p{font-size:15px}.gallery img{display:block;width:min(620px,85vw,67vh);height:auto}.gallery figcaption{text-align:center}
.list{margin-top:26px}.list>h2{font-size:18px;color:#34454b;font-weight:600;margin-bottom:7px}
.textonly.game{grid-template-rows:auto;padding:19px 0;grid-template-areas:"identity body";grid-template-columns: minmax(226px,31%) 1fr;align-items:center;border:0;border-radius:0;border-top:1px solid var(--line);background:none}
.textonly h2{font-size:18px;letter-spacing:-.25px}.textonly .logo{width:42px;height:42px}
.textonly h3{font-size:15px;margin:0 0 2px}.textonly .summary{font-size:14px;color:var(--muted)}
@media(max-width:820px){
header{gap:9px}header p{text-align:left}h1{font-size:27px}
.game{gap:15px 19px;padding:18px}.real .identity{padding:0}.real .links{padding:0}
.real h2{font-size:23px}.real h3{font-size:18px}.real .summary,.trace p{font-size:14px}
.game.real{grid-template-columns:45% minmax(0,1fr)}.session ol{grid-template-columns:repeat(3,minmax(0,1fr))}}
@media(max-width:610px){
main{padding:18px 0}header p{font-size:13px}header{margin-bottom:20px}
.game.real{grid-template-columns:1fr;grid-template-areas:"identity" "lead" "body" "links";gap:15px;padding:17px}
.real .lead{width:100%}.real .summary,.trace p{font-size:15px}.textonly.game{align-items:start;grid-template-columns:1fr;grid-template-areas:"identity" "body";gap:11px}
.textonly .body{margin-left:54px}.textonly h3{margin-bottom:4px}.record{grid-template-columns:1fr;gap:4px}
.session ol{grid-template-columns:repeat(2,minmax(0,1fr))}.gallery{padding:14px}.gallery img{width:min(80vw,68vh)}}
@media print{body{background:white}main{width:100%;padding:0}.game{break-inside:avoid}.gallery,.links button,summary{display:none}}
</style></head>
<body><main>
<header><div><div class="brand">GameRader</div><h1>云手机游玩实录</h1></div>
<p>香港云手机已安装 ${installed} 款　·　${countPhotos} 张实机截图<span>${day}　北京时间</span></p></header>
<div class="grid">${ordered.filter(g=>g.photo).map(card).join('')}</div>
${visionPanel()}
${countPhotos<games.length?'<section class="list"><h2>暂无实机截图</h2>'+ordered.filter(g=>!g.photo).map(card).join('')+'</section>':''}
${historyBlock()}
<p class="foot">只展示服务器取得并通过安全检查的游戏画面。登录、协议、支付页面不留图。只保留最新一张脱敏图。倒计时按观察时记录，实际排期以游戏内为准。</p>
<details><summary><span>查看运行记录和模型费用</span><span>收起运行记录和模型费用</span></summary>
<div class="details"><p>${identified?modelName+'　·　':''}${agentStatus}</p>${visualBudget()}
<p>费用按应用账本统计。已发送表示设备收到操作，画面变化不能单独证明游戏目标已完成。</p>
${rows}${episode(latest)}</div></details>
</main></body></html>`;
const fd=openSync(output,constants.O_CREAT|constants.O_NOFOLLOW|constants.O_WRONLY|constants.O_NONBLOCK,0o600);
try {
  const st=fstatSync(fd);
  valid(st.isFile() && st.nlink===1 && st.uid===process.getuid());
  if(st.mode&0o077)fchmodSync(fd,0o600);
  ftruncateSync(fd,0);
  writeFileSync(fd,html+'\n','utf8');
} finally { closeSync(fd); }
console.log(JSON.stringify({games:games.length,deviceScreenshots:countPhotos,verifiedInstallations:installed,checks:total(0),frames:total(1),stable:total(2),paused}));
