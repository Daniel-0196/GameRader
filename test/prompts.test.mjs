import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyPrompts } from '../prompts.mjs';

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
