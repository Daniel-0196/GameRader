import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyPrompts, diagnosePrompts, cleanGuard } from '../prompts.mjs';

test('local diagnostic uses fixed tags that agree across OCR layouts', () => {
  assert.deepEqual(classifyPrompts(['Tap anywhere to continue!', 'TAP\nto continue']), ['continue','advance','instruction']);
  assert.deepEqual(classifyPrompts(['Drag them to merge. SECRET_STRING', 'Merge the items']), ['merge']);
  assert.deepEqual(classifyPrompts(['Drag to merge', '']), ['unknown']);
  assert.deepEqual(classifyPrompts(['Try again', 'ReTrY']), ['loading']);
  assert.deepEqual(classifyPrompts(['Something Else', 'Something Else']), ['unknown']);
});
test('a single risky result suppresses all hints and all user text', () => {
  for (const risk of ['Verify','buy now','Google','账户登录','＄','Sign in','Terms','Banned','123456','privacy','player id','a@b.co']) {
    assert.deepEqual(classifyPrompts(['Tap to continue', 'Tap to continue '+risk]), ['hold']);
  }
  assert.deepEqual(classifyPrompts([null, 'Drag']), ['hold']);
  assert.deepEqual(classifyPrompts(['Drag']), ['unknown']);
});

test('every legacy blocking marker stays blocked in either OCR layout',()=>{
  const groups = {
    payment:['bill','billing','pay','payment','buy','purchase','order confirmation','shop',
      'checkout','wallet','subscribe','支付','购买','充值'],
    'sign-in':['sign\nup','sign in','login','log in','password','登录','密码'],
    consent:['consent','privacy','terms','隐私','协议'],
    personal:['account','profile','user','chat','email','player id','uid','账号','账户'],
    provider:['GOOGLE'],
    link:['https:','http:','www.'],
    'long-number':['12345','６５４３２１'],
    price:['£1.99','0.99＄','¥ 3'],
    currency:['＄','£','€','￥'],
    'at-sign':['a@b.test'],
  };
  const clear='Tap to merge';
  for (const [guard,words] of Object.entries(groups)) for(const word of words) {
    const risk=clear+' '+word+' PRIVATE';
    for(const [readings,psm11,psm6] of [[[risk,clear],guard,'none'],[[clear,risk],'none',guard]]) {
      assert.deepEqual(classifyPrompts(readings),['hold']);
      assert.deepEqual(diagnosePrompts(readings),{tags:['hold'],guard:{psm11,psm6,agree:false}});
    }
  }
});

test('each account risk marker blocks separately and is attributed only to its own pass',()=>{
  const markers={
    restriction:['banned','suspend','suspended','restricted','unauthorized','封禁'],
    challenge:['captcha'],verification:['verify','verification','验证'],
    'security-notice':['security'],'warning-notice':['warning'],
    'blocked-word':['blocked'],'block-word':['block','ＢＬＯＣＫ'],
  };
  for (const [category,words] of Object.entries(markers)) for (const word of words) {
    const text='Merge '+word+' PRIVATE';
    for (const readings of [[text,'Merge'],['Merge',text]]) assert.deepEqual(classifyPrompts(readings),['hold']);
    assert.deepEqual(diagnosePrompts([text,'Merge']),{tags:['hold'],
      guard:{psm11:'account-risk',psm6:'none',agree:false,risk11:category}});
    assert.deepEqual(diagnosePrompts(['Merge',text]),{tags:['hold'],
      guard:{psm11:'none',psm6:'account-risk',agree:false,risk6:category}});
  }
});

test('category agreement and subtype agreement are independent; stronger markers take precedence',()=>{
  const common={psm11:'account-risk',psm6:'account-risk',agree:true};
  assert.deepEqual(diagnosePrompts(['Block warning PRIVATE','Block it!']),{tags:['hold'],
    guard:{...common,risk11:'warning-notice',risk6:'block-word',riskAgree:false}});
  assert.deepEqual(diagnosePrompts(['BLOCKED verification banned','封禁 PRIVATE']),{tags:['hold'],
    guard:{...common,risk11:'restriction',risk6:'restriction',riskAgree:true}});
  assert.deepEqual(diagnosePrompts(['banned; $0.99','￥']),{tags:['hold'],
    guard:{psm11:'account-risk',psm6:'currency',agree:false,risk11:'restriction'}});
  assert.deepEqual(cleanGuard({...common,riskAgree:true}),common);
  assert.deepEqual(cleanGuard({...common,risk11:'challenge',risk6:'verification',riskAgree:true,text:'private'}),
    {...common,risk11:'challenge',risk6:'verification',riskAgree:false});
  for (const risk11 of ['arbitrary',null,{},['block-word'],'__proto__']) {
    assert.throws(()=>cleanGuard({...common,risk11}),/Invalid guard/);
  }
  assert.throws(()=>cleanGuard({...common,psm6:'none',risk6:'restriction'}),/Invalid guard/);
});

test('diagnosis reports first category per pass and no words, prices, links or identifiers',()=>{
  const cases=[
    [['privacy','terms'],'consent','consent',true],
    [['login and private@b.example','www.example.test'],'sign-in','link',false],
    [['purchase $19.99','buy 123456'],'payment','payment',true],
    [[null,'@'],'invalid','at-sign',false],
    [new Array(2),'invalid','invalid',false],
    [['x'.repeat(8193),'merge'],'invalid','none',false],
  ];
  for(const [values,psm11,psm6,agree] of cases) {
    assert.deepEqual(diagnosePrompts(values),{tags:['hold'],guard:{psm11,psm6,agree}});
  }
  assert.deepEqual(diagnosePrompts(['Merge PRIVATE','merge']),{tags:['merge']});
  assert.deepEqual(diagnosePrompts(['private']),{tags:['unknown']});
});

test('stored diagnostic cannot introduce arbitrary strings or spoof an OCR agreement',()=>{
  const risk={psm11:'currency',psm6:'none',agree:true,text:'private',toJSON:()=> 'private'};
  assert.deepEqual(cleanGuard(risk),{psm11:'currency',psm6:'none',agree:false});
  for(const bad of ['none','other','private',42,{},['currency'],'constructor','__proto__']) {
    assert.throws(()=>cleanGuard({psm11:bad,psm6:'none'}),/Invalid guard/);
  }
});
