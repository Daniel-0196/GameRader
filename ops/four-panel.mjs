// Render only. Usage: node ops/four-panel.mjs status.json store.json /absolute/panel.html
import {readFileSync, writeFileSync, lstatSync, constants, openSync, closeSync, fstatSync, ftruncateSync} from 'node:fs';
import {isAbsolute,resolve} from 'node:path';
import {timeline} from './session-view.mjs';
import {selectedGames} from '../phone-catalog.mjs';

const [input,storePath,output]=process.argv.slice(2);
const valid=b=>{if(!b)throw Error('无法核对本次观察数据');};
valid(process.argv.length===5 && resolve(storePath)!==resolve(output) && isAbsolute(output) && /\.html?$/i.test(output) && resolve(input)!==resolve(output));
function load(path) {
  const stat=lstatSync(path);
  valid(stat.isFile() && stat.size < 1024*1024);
  return JSON.parse(readFileSync(path,{encoding:'utf8',flag:constants.O_NOFOLLOW|constants.O_RDONLY}));
}
const data=load(input),store=load(storePath);
valid(data && typeof data==='object' && !Array.isArray(data) && Array.isArray(store));
const games=[
  {id:'gossip',name:'Gossip Harbor',cn:'绯闻港口',pkg:'com.mergegames.gossipharbor',topic:'订单节奏',
    icon:'M4 14h24l-4 9H9zM15 4v10m1-10 8 7h-8M4 27q3-3 6 0t6 0t6 0t6 0',
    ask:'节日任务会占用主线订单位吗？',evidence:'对照活动开启前后的订单栏，记录同屏订单数、刷新条件和奖励变化。'},
  {id:'tasty',name:'Tasty Travels',pkg:'com.fatmerge.global',topic:'图鉴与相册',
    icon:'M6 5h19v23H6a3 3 0 0 1-3-3V8a3 3 0 0 1 3-3zm-3 19q1-2 3-2h19M8 5v17m8-13 1.6 3 3.4.5-2.5 2.4.6 3.4-3.1-1.6-3.1 1.6.6-3.4-2.5-2.4 3.4-.5z',
    ask:'相册的卡包从哪里获得？',evidence:'检查订单、工坊和任务的奖励预览，再对照相册中的卡片来源与重复卡说明。'},
  {id:'travel',name:'Travel Town',pkg:'io.randomco.travel',topic:'生产器',
    icon:'M29 16a13 13 0 1 1-26 0 13 13 0 1 1 26 0zM22 10l-4 8-8 4 4-8zM16 4v2m0 20v2M4 16h2m20 0h2',
    ask:'活动物品从哪条生产链出现？',evidence:'沿物品来源回看生产器，记录是否独立于主棋盘、是否消耗体力，以及冷却提示。'},
  {id:'foodstars',name:'Foodstars',pkg:'com.merge.game.foodstars',topic:'赛季与目标',
    icon:'M16 3l4 8.2 9 1.3-6.5 6.3L24 28l-8-4.3L8 28l1.5-9.2L3 12.5l9-1.3zM13 16h.1m5.8 0h.1m-5.5 3q2.5 2 5 0',
    ask:'订单、集卡和剪贴簿会共用一条进度吗？',evidence:'对照三个活动的目标、积分图标和结算时间，检查是否存在共用的赛季奖励轨道。'}
];
const translated=new Map([
  ['Take a bite and save the holiday season!','尝一口美食，拯救这个假日季！'],
  ['New Album: Winter Gathering','全新相册《冬日欢聚》'],
  ['New: Christmas Workshop','全新活动「圣诞工坊」'],
  ['Which Christmas gift will you merge first?','你想先合成哪份圣诞礼物？'],
  ['Light up the Christmas spirit! Collect winter cards and win holiday rewards!','点亮圣诞，收集冬日卡片赢节日奖励！'],
  ['Thanksgiving gifts are on the way! Complete orders to unlock awesome rewards!','感恩节好礼将至，完成订单解锁奖励！'],
  ['Put on fluffy PJs! Make Christmas crafts and a custom scrapbook to win gifts!','穿上毛绒睡衣，做圣诞手工和专属剪贴簿赢礼物！']
]);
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
const publicAt=lstatSync(storePath).mtimeMs;
const get=(rows,id)=>Array.isArray(rows) && rows.filter(r=>r?.game===id).length===1?rows.find(r=>r?.game===id):null;
// The pilot's ledger is independent of the earlier observer and manual entry
// receipts. Never pass model output, OCR, URLs or diagnostics into the page.
const modelName='SmolLM2-135M-Instruct-Q8_0';
const facts=new Map(Object.entries({
  terms:'疑似协议提示','google-login':'疑似 Google 登录',story:'剧情提示',merge:'合成提示',
  loading:'加载中',blocked:'操作受限',unknown:'画面待识别',observe:'观察画面'
}));
const proposals=new Map(Object.entries({
  terms:'处理协议提示','google-login':'处理 Google 登录提示',story:'推进剧情',merge:'合成物品',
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
  valid(selectedGames.some(x=>x.id===g.id && x.pkg===g.pkg));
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
    g.next='商店在这台设备上未提供安装入口。保留公开活动供对照，实机体验需另用兼容设备。';
  }
  if (!counts[2]) g.features='';
  const events=get(store,g.id)?.events;
  g.events=(Array.isArray(events)?events:[]).filter(e=>typeof e?.id==='string' && /^\d{1,24}$/.test(e.id)
      && typeof e.title==='string' && e.title.length<=300 && e.title.trim() &&
      !/[<>@]|https?:|www[.]|[\u0000-\u001f\u202a-\u202e]/i.test(e.title) &&
      e.url==='https://play.google.com/store/apps/eventdetails/'+e.id+'?hl=en&gl=US');
}
const total=k=>games.every(g=>g.counts[k]!=null)?games.reduce((sum,g)=>sum+g.counts[k],0):'—';
const invKnown=Array.isArray(roster);
const installed=invKnown?games.filter(g=>g.installed).length:'—';
const publicCount=games.reduce((n,g)=>n+g.events.length,0);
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
  const submitted=s.submittedAt?'已提交':s.reservedAt?'仅有预留记录':'无提交回执';
  const title=s.effect?.stage==='source-clear-target-changed'?'已核实两格变化':s.effect?'效果待核实':
    s.submittedAt?'已提交，等待复核':s.reservedAt?'提交结果未确认':s.model?'已作决定，未提交':'已识别棋盘';
  return '<section class="shell session"><div class="modelbar"><div><h2>Tasty Travels · '+title+'</h2>'+
    visualBudget()+'</div><small>香港服务器 · 独立教学复核</small></div><ol>'+
    step('百炼场景','识别为棋盘',s.sourceAt,true)+
    step('棋盘结构',label(s.board),s.board?.at,s.board?.stage==='measured')+
    step('引导手势',motion?video.frames+' 帧 · '+video.votes.length+' 次向'+(video.direction===1?'右':'左'):label(s.hand),s.hand?.at,motion)+
    step('独立复核',label(s.batch),s.batch?.at,s.batch?.stage==='ready')+
    step('模型选择',s.model?.decision==='merge'?'提议合成':s.model?'暂不操作':'暂无决定',s.model?.at,s.model?.decision==='merge')+
    step('设备回执',submitted,s.submittedAt||s.reservedAt,!!s.submittedAt)+
    step('操作后复核',label(s.effect),s.effect?.at,s.effect?.stage==='source-clear-target-changed')+'</ol>'+
    '<p class="note">仅展示能逐步追溯至同一条分类回执的记录。手势方向来自游戏引导。物品等级和资源变化需另行核实。'+
    (session.previous?'上一轮的测量未计入本轮。':'')+'</p></section>';
}
const last=Math.max(posted,inventoryAt,refreshed,evidenceAt,...games.flatMap(g=>[g.checkAt,g.pilot?.at||0]));
const entries=games.filter(g=>g.entry);
const independent=present || entries.length>0;
const scope=independent?'云手机观察记录':focus?.unavailable?'轮巡状态待核对':!enabled?'四款轮巡未确认':data.windowOpen===false?'观察窗口已暂停':'已选定四款游戏';
const activeLabel=independent?'以下仅统计独立观察，未计入模型动作':enabled && step && (focusTitle || step.game===null) && stages.has(step.stage)
  ? [focusTitle?.name,stages.get(step.stage),details.get(step.detail)].filter(Boolean).join(' · ')
  : !enabled?'等待四款轮巡记录':'等待首轮设备检查';
const period=s=>{
  if(typeof s!=='string')return '';
  const m=/^(Ends|Starts|Begins) (on|in) (.+)$/.exec(s);
  if(!m)return '';
  const action=m[1]==='Ends'?'结束':'开始';
  if(m[2]==='on' && /^(?:0[1-9]|1[0-2])\/(?:0[1-9]|[12]\d|3[01])$/.test(m[3])) {
    const [month,day]=m[3].split('/');
    return Number(month)+' 月 '+Number(day)+' 日'+action;
  }
  const n=/^(\d{1,3}) (days?|hours?|minutes?)$/.exec(m[3]);
  return n ? n[1]+(n[2][0]==='d'?' 天':n[2][0]==='h'?' 小时':' 分钟')+'后'+action:'';
};
const link=(part,id,title,style)=>'<a target="_blank" rel="noopener noreferrer" class="'+style+'" href="https://play.google.com/store/apps/'+part+esc(id)+(part.includes('?')?'&amp;':'?')+'hl=en&amp;gl=US">'+title+'<span aria-hidden="true">↗</span></a>';
const glyph=g=>'<span class="symbol" aria-hidden="true"><svg width="27" height="27" viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="'+g.icon+'"/></svg></span>';
const title=g=>'<div class="title">'+glyph(g)+'<div><b lang="en">'+g.name+'</b>'+(g.cn?'<small>'+g.cn+'</small>':'')+'</div></div>';
const metric=(value,label,desc)=>'<div class="metric"><small>'+label+'</small><strong>'+value+'</strong><p>'+desc+'</p></div>';
const tally=(label,n)=>'<div><small>'+label+'</small><b>'+(n??'—')+'</b></div>';
const stepCell=(label,value,tone='')=>'<div class="cell"><small>'+label+'</small><b class="'+tone+'">'+value+'</b></div>';
const gamePanel=g=>{
  const a=g.pilot;
  const fallback=g.install==='设备不兼容'?'设备不兼容':g.install==='未安装'?'尚未安装':'暂无模型记录';
  const time=a?.at?fmt(a.at):'';
  return '<section class="agentgame '+g.id+'"><div class="agenttop"><a href="#'+g.id+'">'+title(g)+'</a><small>'+time+'</small></div>'+
    '<div class="tallies">'+tally('轮次',a?.rounds)+tally('已发送',a?.submitted)+tally('确认画面变化',a?.confirmed)+'</div>'+
    '<div class="allowance"><span>剧情与合成步数</span><meter min="0" max="'+(budget??1)+'" value="'+(a?.used??0)+'" aria-label="已用剧情与合成额度"'+
      (a?.counts?'':' hidden')+'></meter><b>'+(a?.used??'—')+' / '+(budget??'—')+'</b></div>'+
    '<div class="steps">'+stepCell('画面线索',a?.fact??'—')+stepCell('模型提议',a?.decision??'—')+
    stepCell('本轮结果',a?.outcome??fallback,a?.tone??'neutral')+'</div>'+
    (a?.reason?'<p class="reason">本轮原因 · '+a.reason+'</p>':'')+'</section>';
};
const receipt=entries.length?'<div class="receipts"><b>早前人工授权记录</b>'+
  entries.map(g=>'<span>'+g.name+' · '+g.entry+'</span>').join('')+
  '<small>单独记录，不计入模型预算或发送次数。发送动作无法证明游戏已接受协议。</small></div>':'';
const modelPanel=!present?receipt:
  '<div class="shell pilot"><div class="modelbar"><div><h2>服务器 CPU 模型</h2><p>'+
  (identified?modelName:'模型名称未确认')+'</p></div><div class="state"><b class="'+(auto?'ok':'neutral')+'">'+agentStatus+
  '</b><small>'+(refreshed?'记录更新于 '+fmt(refreshed):'更新时间待核实')+'</small></div></div>'+
  '<div class="agentgrid">'+games.map(gamePanel).join('')+'</div>'+
  '<p class="note">每款免费引导单独计数，协议和已有账号登录各限一次，另计。程序发送前先预留次数。已发送和确认画面变化为累计次数，下方三项对应最近一轮。画面变化不能单独证明完成了合成或登录。横线表示尚无可核实数据。</p></div>'+receipt;
const event=e=>{
  const time=[period(e.start),period(e.end)].filter(Boolean).join(' · ');
  return '<li><div class="copy">'+link('eventdetails/',e.id,esc(translated.get(e.title)||e.title),'event')+
    (translated.has(e.title)?'<div lang="en">'+esc(e.title)+'</div>':'')+'</div><span class="time '+(time?'timed':'')+'">'+(time||'时间待核实')+'</span></li>';
};
const row=g=>'<div class="row '+g.id+'"><a class="jump" href="#'+g.id+'">'+title(g)+'</a><div class="install"><b class="'+g.tone+'">'+g.install+'</b><small>'+g.source+(g.version?' · v'+esc(g.version):'')+'</small></div>'+
  g.counts.map((v,i)=>'<div class="num"><span>'+['检查','有画面','稳定提示'][i]+'</span><b>'+String(v??'—')+'</b></div>').join('')+
  '<div class="recent"><b class="'+g.signal+'">'+g.detail+'</b><small>'+
  [g.guard?.summary,g.checkAt?fmt(g.checkAt):''].filter(Boolean).join(' · ')+'</small></div></div>';
const field=g=>'<section class="field '+(g.signal==='attention'?'review':'')+'">'+
  '<div class="fieldhead"><b>'+(independent?'独立观察 · ':'')+g.context+'</b><small>'+(g.checkAt?fmt(g.checkAt):'')+'</small></div>'+
  '<strong class="'+g.signal+'">'+g.detail+'</strong>'+
  (g.guard?'<div class="agreement"><b>'+g.guard.summary+'</b>'+
    g.guard.modes.map((mode,i)=>'<span>'+['甲','乙'][i]+'路 · '+mode+'</span>').join('')+'</div>':'')+
  (g.features?'<p class="past">实机记录曾出现'+g.features+'提示。</p>':'')+
  (independent && g.install!=='设备不兼容'?'':'<p class="next"><b>下一步</b>'+g.next+'</p>')+'</section>';
const card=g=>'<article class="'+g.id+'" id="'+g.id+'"><div class="cardtop">'+title(g)+link('details?id=',g.pkg,'Google Play','store')+'</div>'+
  field(g)+
  '<section class="question"><div>'+g.topic+' <span>· 待实测</span></div><h3>'+g.ask+'</h3><p>'+g.evidence+'</p></section>'+
  '<h4>商店活动 <span>'+g.events.length+'</span></h4><ul>'+(g.events.length?g.events.map(event).join(''):'<li>本批暂无已核实条目</li>')+'</ul></article>';
const html=`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>GameRader · ${present?'四款合成游戏自主运行记录':'四款合成游戏实机观察'}</title>
<style>
:root{color-scheme:light;--ink:#192f3b;--muted:#536975;--line:#dce5e7;--accent:#087469;--deep:#123343;--paper:#fff;--bg:#f2f6f7}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;font-variant-numeric:tabular-nums;-webkit-font-smoothing:antialiased}
a{color:inherit;text-decoration:none}a:hover,a:focus-visible{text-decoration:underline;text-underline-offset:.22em}a:focus-visible{outline:2px solid var(--accent);outline-offset:4px}
h1,h2,h3,h4,p,ul{margin:0;padding:0}ul{list-style:none}main,.wrap{width:min(1180px,92%);margin:auto}
header{color:#fff;background:linear-gradient(112deg,#0c2838 0%,#123a46 58%,#104e50 100%);padding:20px 0 86px;position:relative;isolation:isolate;overflow:hidden}
.radar{position:absolute;z-index:-1;right:max(2vw,calc((100vw - 1200px)/2));bottom:-68px;opacity:.65;pointer-events:none}
header .top,.intro,.sub,.title,.cardtop,.question div,.summary,.strip,.foot,.time,.mini{display:flex;align-items:center;gap:12px}
header .top,.intro,.sub,.cardtop,.strip,.foot{justify-content:space-between}.top{padding-bottom:16px;border-bottom:1px solid #ffffff28}.brand{font-size:20px;letter-spacing:-.6px;font-weight:700}.brand span{color:#8aebca}.mark{height:9px;width:9px;border-radius:50%;background:#8aebca;box-shadow:0 0 0 4px #8aebca29;margin:0 3px}
.top .meta,.intro p{color:#cde0e4;font-size:13px}.intro{margin:26px 0 5px;align-items:flex-end}.intro p{font-size:14px;margin-top:8px}h1{font-size:clamp(27px,3.2vw,40px);letter-spacing:-.5px;line-height:1.25}
main{position:relative;margin-top:-58px;padding-bottom:30px}.shell,article{background:var(--paper);border:1px solid var(--line);border-radius:18px;overflow:hidden;box-shadow:0 4px 12px #19394c04}
.summary{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));padding:24px 0;gap:0}
.metric{padding:0 clamp(16px,2.4vw,34px);border-left:1px solid var(--line)}.metric:first-child{border:none}.metric small{font-size:14px;font-weight:600;color:var(--ink)}.metric strong{font-size:34px;line-height:1.2;display:block;letter-spacing:-1px;margin:5px 0}.metric strong span{font-size:19px;color:#77909c;margin-left:5px;font-weight:500}.metric p,.sub p,.note,.foot,small,li [lang=en]{color:var(--muted);font-size:13px}
.metric:first-child strong{color:var(--accent)}.strip{background:#e9f6f1;border-top:1px solid #d3eae2;color:#135749;padding:13px 23px;font-size:14px;flex-wrap:wrap}.strip strong{font-weight:650}.strip i{width:6px;height:6px;background:currentColor;border-radius:50%}.strip .mini{gap:9px}.strip span{font-weight:500}
.sub{margin:30px 0 14px;align-items:baseline;flex-wrap:wrap;gap:6px}h2{font-size:21px;letter-spacing:.25px}h2 em{color:#65838e;font-size:13px;font-style:normal;margin-right:10px;font-weight:650;letter-spacing:1px;vertical-align:3px}
.row{padding:17px 23px;display:grid;grid-template-columns:1.5fr 1.35fr .48fr .56fr .72fr 1.72fr;gap:15px;align-items:center;border-top:1px solid var(--line)}
.head{background:#e9f0f2;border:0;padding-top:11px;padding-bottom:11px;font-size:13px;color:#4c6270;font-weight:600}.head span:nth-child(n+3):nth-child(-n+5),.num{text-align:center}
.gossip{--tint:#ebf3ff;--fg:#22569d}.tasty{--tint:#fff2df;--fg:#8a5108}.travel{--tint:#eeeefc;--fg:#5941a6}.foodstars{--tint:#fcebef;--fg:#a02e56}.symbol{width:42px;height:42px;display:grid;place-items:center;background:var(--tint);color:var(--fg);flex:none;border-radius:13px}.title{gap:11px;line-height:1.32}.title b{font-size:16px;letter-spacing:-.22px}.row small,.title small{display:block;font-size:12px;margin-top:3px;overflow-wrap:anywhere}.row .recent b,.row .install b{font-size:14px;font-weight:600}
.neutral{color:#526574}.ok{color:#007560}.attention{color:#a04510}.num b{font-size:18px;font-weight:600}.num span{display:none}
.note{padding:14px 23px;background:#f9fbfb;border-top:1px solid var(--line)}
.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px;align-items:stretch}
article{padding:23px;scroll-margin-top:15px;position:relative}article:target{outline:2px solid var(--fg);outline-offset:2px}
article .title b{font-size:20px}.store{font-size:13px;color:var(--accent);font-weight:600;white-space:nowrap}.store span,.event span{font-weight:400;margin-left:5px;color:var(--accent)}
.field{border:1px solid var(--line);border-radius:12px;padding:14px 16px;margin-top:18px;background:#f8fafb}.field.review{background:#fffaf3;border-color:#f1dcc2}.fieldhead,.agreement{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px}.fieldhead{font-size:13px;color:var(--muted)}.fieldhead small{font-size:12px}.field strong{display:block;margin-top:5px;font-size:16px}
.agreement{justify-content:flex-start;margin-top:7px;font-size:13px;color:#804414}.agreement b{font-weight:600;margin-right:4px}.agreement span{padding:3px 7px;background:#faecd9;border-radius:6px}.field p{font-size:14px;line-height:1.65;margin-top:10px}.field .past{font-size:13px;color:var(--muted)}.next{border-top:1px solid var(--line);padding-top:10px}.next b{margin-right:9px}.review .next{border-color:#f1dcc2}.field+.question{margin-top:12px}.recent{min-width:0}
.question{background:var(--tint);padding:16px 17px;margin-top:18px;border-radius:12px}.question div{color:var(--fg);gap:5px;font-size:13px;font-weight:650}.question div span{font-weight:500}h3{font-size:17px;font-weight:650;line-height:1.45;margin:5px 0}.question p{font-size:14px;line-height:1.65;color:#41545e}
h4{margin:20px 0 4px;font-size:14px}h4 span{font-size:12px;font-weight:600;color:var(--muted);padding:2px 7px;background:#ecf1f3;border-radius:7px;margin-left:3px}li{display:flex;gap:12px;justify-content:space-between;align-items:flex-start;padding:14px 0;border-bottom:1px solid var(--line)}li:last-child{border:none;padding-bottom:0}.copy{min-width:0}.event{font-weight:600;font-size:15px;line-height:1.5}li [lang=en]{margin-top:4px;font-size:13px;line-height:1.5;overflow-wrap:anywhere}
.time{font-size:12px;color:var(--muted);padding:3px 8px;white-space:nowrap;background:#f0f3f5;border-radius:6px;flex:none}.timed{color:#10665e;background:#e4f5ef}
.foot{align-items:flex-start;gap:22px;line-height:1.8;padding:20px 2px}.foot a{font-weight:600;color:var(--accent);white-space:nowrap}
@media(max-width:950px){.row{grid-template-columns:1.5fr 1.2fr .45fr .55fr .75fr 1.4fr;gap:10px;padding-left:16px;padding-right:16px}.row .symbol{width:36px;height:36px}.row .title{gap:7px}.row .title b{font-size:14px}.row .install b,.row .recent b{font-size:13px}article{padding:18px}article .title b{font-size:17px}.grid{gap:13px}li{flex-direction:column;gap:6px}}
@media(max-width:790px){main,.wrap{width:min(94%,650px)}.grid{grid-template-columns:1fr;gap:16px}li{flex-direction:row;gap:12px}.head{display:none}.row:not(.head){display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:13px 8px;padding:18px 17px}.head+.row{border:0}.row .jump{grid-column:span 3}.row .install{grid-column:span 3;text-align:right}.row .recent{grid-column:1/-1;display:flex;justify-content:space-between;align-items:center;gap:6px}.recent small{flex:none}.row .num{grid-column:span 2;display:flex;align-items:center;justify-content:space-between;padding:8px 11px;gap:2px;background:#f3f6f7;border-radius:8px}.num span{display:block;font-size:12px;color:var(--muted)}.row .title b{font-size:16px}.row .symbol{width:40px;height:40px}.row .title{gap:10px}.metric{padding:0 14px}.metric strong{font-size:28px}.metric p{font-size:12px}.metric small{font-size:13px}.note{padding:12px 17px}.strip{padding:12px 15px;gap:5px 14px}.foot{flex-direction:column;gap:6px}.sub{margin-top:23px}.radar{right:-82px;opacity:.25}}
@media(max-width:570px){main,.wrap{width:92%}.top .meta{font-size:11px}.brand{font-size:17px}.intro p{font-size:13px}.summary{grid-template-columns:repeat(2,minmax(0,1fr));row-gap:20px;padding:18px 0}.metric:nth-child(3){border-left:0}.metric strong{margin:2px 0}.strip{display:grid}.intro{margin-top:22px}li{flex-direction:column;gap:6px}.cardtop{gap:4px}.row .num{padding:7px 9px}.num b{font-size:16px}article{padding:17px}article .title b{font-size:16px}.title{gap:8px}.question{padding:14px;margin-top:16px}.sub p{font-size:12px}.foot{font-size:12px}.store{font-size:12px}.symbol{width:39px;height:39px}h2{font-size:19px}}
@media(max-width:400px){.row .title b{font-size:14px}.row .symbol{width:32px;height:32px}.row .title{gap:6px}.row .num{flex-direction:column}.row .recent{align-items:flex-start;flex-direction:column;gap:0}.symbol svg{width:22px}.metric p{font-size:11px}.top .meta{max-width:156px;text-align:right}.store{font-size:11px}.cardtop .title b{font-size:15px}}
@media(max-width:790px){.row .recent{flex-wrap:wrap}.recent small{flex:0 1 auto}.field{padding:13px 14px}.agreement b{width:100%}}
@media print{body{background:white}header{print-color-adjust:exact}main,.wrap{width:100%}article,.row,.summary,li,.question,.field{break-inside:avoid}.grid{display:block}article{margin:12px 0}.foot a{display:none}.shell,article{box-shadow:none}.sub{break-after:avoid}}
.modelbar,.agenttop,.allowance,.receipts{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.modelbar{padding:19px 24px;background:linear-gradient(105deg,#ecfaf5,#f6fbfb);border-bottom:1px solid var(--line)}
.modelbar p,.state small,.agenttop small{font-size:13px;color:var(--muted);margin-top:4px;display:block}
.modelbar h2{font-size:20px}.state{text-align:right}.state b{font-size:15px}.agentgrid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1px;background:var(--line)}
.agentgame{padding:21px 24px;background:white;min-width:0;break-inside:avoid}.agenttop .title b{font-size:17px}
.tallies,.steps{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin-top:15px}
.tallies small,.cell small{display:block;font-size:13px}.tallies b{font-size:25px;letter-spacing:-.4px;font-weight:650;line-height:1.3}.tallies div:last-child b{color:var(--accent)}
.allowance{justify-content:flex-start;font-size:13px;margin:9px 0 15px;color:var(--muted)}
.allowance b{margin-left:auto;color:var(--ink)}.allowance meter{flex:1;min-width:24px;max-width:100%;height:13px;accent-color:var(--fg)}
.allowance meter::-webkit-meter-bar{border:none;border-radius:6px;background:var(--tint)}.allowance meter::-webkit-meter-optimum-value{background:var(--fg);border-radius:6px}
.steps{border-top:1px solid var(--line);padding-top:13px}.cell b{display:block;font-size:14px;font-weight:600;line-height:1.5;margin-top:4px;overflow-wrap:anywhere}
.agentgame .reason{font-size:13px;color:var(--muted);margin-top:8px}.receipts{justify-content:flex-start;gap:7px 16px;margin:13px 0 0;background:white;border:1px solid var(--line);padding:14px 21px;border-radius:14px;font-size:13px}
.receipts span{color:var(--muted)}.receipts small{width:100%}.receipts:first-child{margin-top:0}
@media(max-width:950px){.agentgame{padding:17px 18px}.agenttop small{margin-top:0;font-size:12px}.agenttop .title b{font-size:15px}.agenttop .symbol{width:35px;height:35px}.agenttop .title{gap:8px}}
@media(max-width:790px){.agentgrid{grid-template-columns:minmax(0,1fr)}.modelbar{padding:16px 18px}.receipts{padding:14px 17px}.modelbar h2{font-size:18px}.tallies b{font-size:23px}}
@media(max-width:520px){.state{text-align:left;width:100%;border-top:1px solid var(--line);padding-top:10px;display:flex;align-items:baseline;gap:4px 10px;flex-wrap:wrap;justify-content:space-between}.modelbar p,.state small,.tallies small,.cell small{font-size:12px}.agenttop small{font-size:11px}.tallies,.steps{gap:8px}.cell b{font-size:13px}.agenttop{gap:5px}.agentgame .title b{font-size:14px}}
@media print{.agentgrid{display:block}.agentgame{border-bottom:1px solid var(--line)}.modelbar{break-after:avoid}}
.session{margin-bottom:18px}.session ol{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));padding:20px 22px 13px;list-style:none;margin:0}
.session li{display:block;border:none;padding:13px 8px 2px 0;position:relative;border-top:2px solid var(--line)}
.session li:before{content:"";position:absolute;left:0;top:-6px;width:10px;height:10px;border-radius:50%;background:var(--line);box-shadow:0 0 0 3px white}
.session .done:before{background:var(--accent)}.session .hold:before{background:#bd661a}.session li b,.session li time{display:block}
.session li b{font-size:14px;line-height:1.5;margin:4px 0}.session li time{font-size:11px;color:var(--muted)}.session li.done b{color:#096356}.session li.hold b{color:#8c490d}.session li.pending b{color:#657581;font-weight:500}
@media(max-width:980px){.session ol{grid-template-columns:repeat(4,minmax(0,1fr));row-gap:18px}}
@media(max-width:600px){.session ol{grid-template-columns:1fr;padding:16px 20px;gap:0}.session li{border:0;border-left:2px solid var(--line);display:grid;align-items:baseline;grid-template-columns:72px 1fr 58px;gap:6px;padding:5px 0 5px 16px}.session li:before{left:-6px;top:14px}.session li b{font-size:13px}.session li time{text-align:right}.session li time span{white-space:nowrap;display:block}}
</style></head>
<body id="top"><header>
<svg class="radar" viewBox="0 0 370 350" width="370" height="350" fill="none" aria-hidden="true">
<g stroke="#74dbbd" opacity=".26"><circle cx="189" cy="176" r="144"/><circle cx="189" cy="176" r="107"/><circle cx="189" cy="176" r="73"/><circle cx="189" cy="176" r="38"/><path d="M189 16v320M25 176h328M85 72l208 208M85 280 293 72"/></g><path d="M189 176 300 84A144 144 0 0 0 191 32Z" fill="#8aecc1" opacity=".16"/><path d="M189 176 300 84" stroke="#7aeabc" stroke-width="2"/><circle cx="189" cy="176" r="5" fill="#aaf2dd"/><circle cx="246" cy="127" r="5" fill="#cbfff4"/><circle cx="121" cy="145" r="4" fill="#eccc91"/><circle cx="142" cy="99" r="3" fill="#82ddc2"/></svg>
<div class="wrap"><div class="top"><div class="mini"><i class="mark"></i><b class="brand">Game<span>Rader</span></b></div><span class="meta">香港云手机　/　北京时间</span></div>
<div class="intro"><div><h1>${present?'四款合成游戏自主运行记录':'四款合成游戏实机观察'}</h1><p>${last?'最近一次记录　'+fmt(last,true):'暂未取得四款游戏的实机记录'}</p></div></div></div></header>
<main>
${episode(latest)}
${modelPanel}
${independent?'<div class="sub"><h2><em>01</em>云手机独立观察</h2><p>安装与画面检测单独统计</p></div>':''}
<div class="shell"><div class="summary">
${metric(installed+'<span>/ 4</span>','已核实安装','Google Play 来源')}
${metric(total(0),'前台检查','四款游戏合计次数')}
${metric(total(1),'取得画面','有画面的检查次数')}
${metric(total(2),'稳定提示','两帧结果一致的次数')}
</div><div class="strip"><div class="mini"><i></i><strong>${scope}</strong></div><span>${activeLabel}</span></div></div>
<div class="sub"><h2><em>${independent?'02':'01'}</em>${independent?'安装与观察明细':'云手机进度'}</h2><p>${inventoryAt?'安装盘点　'+fmt(inventoryAt):'尚无有效安装盘点'}</p></div>
<div class="shell"><div class="row head"><span>游戏</span><span>安装状态</span><span>检查</span><span>有画面</span><span>稳定提示</span><span>最近一次结果</span></div>
${games.map(row).join('')}
<p class="note">${paused?'<strong>'+paused+' 款游戏在独立观察时触发安全暂停。</strong> ':''}仅统计当前保留的观察记录。商店初审不计入游戏检查。稳定提示代表连续两帧识别结果相同，不能证明已合成、交单或完成活动。横线表示缺少数据。${games.some(g=>g.guard)?'<br>甲、乙两路用不同排版方式识别同一张画面。即使分类一致，也可能误读，无法确认出现了协议、登录或其他弹窗。':''}</p></div>
<div class="sub"><h2><em>${independent?'03':'02'}</em>实机复核与活动对照</h2><p>美区 Google Play　·　${publicCount} 条公开活动　·　快照 ${fmt(publicAt)}</p></div>
<div class="grid">${games.map(card).join('')}</div>
<footer class="foot"><p>中文为活动标题译文，英文为商店原文。倒计时以商店数据快照为准，离线页面不会自动倒数。游戏内开放时间和参与资格需在实机确认。</p><a href="#top">回到顶部 ↑</a></footer>
</main></body></html>`;
const fd=openSync(output,constants.O_CREAT|constants.O_NOFOLLOW|constants.O_WRONLY|constants.O_NONBLOCK,0o600);
try {
  const st=fstatSync(fd);
  valid(st.isFile() && st.nlink===1);
  ftruncateSync(fd,0);
  writeFileSync(fd,html+'\n','utf8');
} finally { closeSync(fd); }
console.log(JSON.stringify({games:games.length,publicActivities:publicCount,verifiedInstallations:installed,checks:total(0),frames:total(1),stable:total(2),paused}));
