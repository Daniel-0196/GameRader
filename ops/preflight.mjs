// Operator workstation only. Read-only, no CLI profile or metadata fallback.
import { createHash, createHmac, randomUUID } from 'node:crypto';
import https from 'node:https';

const key = process.env.ALIBABA_CLOUD_ACCESS_KEY_ID;
const secret = process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET;
const token = process.env.ALIBABA_CLOUD_SECURITY_TOKEN;
if (!key || !secret) throw Error('Missing Alibaba Cloud credentials');
const region = 'cn-hongkong';
const sha = data => createHash('sha256').update(data).digest('hex');
const safe = value => /^[\w.-]{1,100}$/.test(value || '') ? value : 'unknown';

async function read(service, version, action, parameters = {}) {
  const host = service + '.aliyuncs.com';
  const params = new URLSearchParams(parameters);
  params.sort();
  const headers = {
    host, 'x-acs-action': action, 'x-acs-version': version,
    'x-acs-content-sha256': sha(''), 'x-acs-signature-nonce': randomUUID(),
    'x-acs-date': new Date().toISOString().split('.')[0] + 'Z',
  };
  if (token) headers['x-acs-security-token'] = token;
  const names = Object.keys(headers).sort();
  const lines = names.map(k => k + ':' + headers[k] + '\n').join('');
  const signed = names.join(';');
  const canon = ['POST','/',params.toString(),lines,signed,sha('')].join('\n');
  const signature = createHmac('sha256',secret).update('ACS3-HMAC-SHA256\n'+sha(canon)).digest('hex');
  headers.authorization = 'ACS3-HMAC-SHA256 Credential=' + key + ',SignedHeaders=' + signed + ',Signature=' + signature;
  return new Promise((resolve,reject) => {
    const req = https.request({host,path:'/?'+params.toString(),method:'POST',headers,signal:AbortSignal.timeout(15000)}, res => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', d => raw += d);
      res.on('error',reject);
      res.on('end',()=>{
        try {
          const data = JSON.parse(raw);
          if (res.statusCode !== 200 || data.Success === false) {
            reject({code:safe(data.Code),status:res.statusCode});
          } else resolve(data);
        } catch {reject({code:'InvalidJSON',status:res.statusCode});}
      });
    });
    req.on('error',reject);
    req.end();
  });
}

async function check(label, get, summary = () => '') {
  try {
    const data = await get();
    console.log(label, 'OK', summary(data));
    return data;
  } catch (error) {
    console.error(label, error.status || '', safe(error.code));
    process.exitCode = 1;
  }
}

const identity = await check('GetCallerIdentity', () => read('sts','2015-04-01','GetCallerIdentity'), d => ({
  type: safe(d.IdentityType), account: '***'+String(d.AccountId).slice(-4),
  principal: safe(d.Arn?.split('/')[1]) === 'unknown' ? 'masked' : d.Arn.split('/')[1].slice(0,4)+'***',
}));
if (identity?.AccountId) {
  const eds = (action, args) => read('eds-aic.cn-shanghai','2023-09-30',action,{BizRegionId:region,...args});
  const vpc = action => read('vpc.'+region,'2016-04-28',action,{RegionId:region,PageSize:10});
  const swas = action => read('swas.'+region,'2020-06-01',action,{RegionId:region});
  await check('DescribeSpec', () => eds('DescribeSpec',{ChargeType:'PostPaid',SaleMode:'Instance'}),
    d => ({target:(d.SpecInfoModel || []).some(s => s.SpecId === 'acp.std.large')}));
  await check('DescribeAndroidInstanceGroups', () => eds('DescribeAndroidInstanceGroups',{MaxResults:1}));
  await check('DescribeVpcs', () => vpc('DescribeVpcs'));
  await check('DescribeNatGateways', () => vpc('DescribeNatGateways'));
  await check('DescribeEipAddresses', () => vpc('DescribeEipAddresses'));
  await check('ListPlans', () => swas('ListPlans'),
    d => (d.Plans || []).filter(p => Number(p.OriginPrice) <= 34).map(p => [safe(p.PlanId),p.OriginPrice,p.Currency]));
  await check('ListInstances', () => swas('ListInstances'));
  if (identity.IdentityType === 'RAMUser' && identity.Arn?.includes('/')) {
    await check('ListPoliciesForUser', () => read('ram','2015-05-01','ListPoliciesForUser',
      {UserName:identity.Arn.split('/')[1]}), d => ({direct:(d.Policies?.Policy||[]).map(p=>p.PolicyType==='System'?safe(p.PolicyName):'custom')}));
  }
}
