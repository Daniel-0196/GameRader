import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { skyGameById } from '../sky/catalog.mjs';
import { SkyMemory } from '../sky/memory.mjs';
import { parseQwenManagerJson } from '../sky/qwen-manager.mjs';
import { SkyTelemetry } from '../sky/telemetry.mjs';
import { HYBRID_PILOT_VERSION, runV6HybridTurn } from '../sky/v6-bridge.mjs';

const FAKE_PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(120, 0x42),
]);

test('parseQwenManagerJson extracts progress, live-ops event, summary, and nextHint cleanly', () => {
  const raw = '```json\n{"progress":{"level":"Lv.3","meta_goal":"Renovate Bakery","resources":"体力92 金币210"},"event":{"name":"圣诞烘焙节","kind":"event","countdown":"2d 5h"},"summary_zh":"本局合成3次升级至Lv.3，发现圣诞活动弹窗","next_hint":"先领取左上角圣诞活动免费体力，再点黄色种子袋"}\n```';
  const parsed = parseQwenManagerJson(raw);
  assert.equal(parsed.progress.level, 'Lv.3');
  assert.equal(parsed.progress.metaGoal, 'Renovate Bakery');
  assert.equal(parsed.event.name, '圣诞烘焙节');
  assert.equal(parsed.event.countdown, '2d 5h');
  assert.match(parsed.summaryZh, /Lv\.3/);
  assert.match(parsed.nextHint, /圣诞活动/);
});

test('runV6HybridTurn dispatches v6 control, pulls PNG evidence, runs Qwen audit, and syncs memory/telemetry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'radarpilot-v6-test-'));
  try {
    const memory = new SkyMemory(join(dir, 'memory.json'));
    const telemetry = new SkyTelemetry({
      telemetryPath: join(dir, 'telemetry.json'),
      shotsDir: join(dir, 'shots'),
    });
    const game = skyGameById('yumtopia');
    memory.recordTip(game.id, '优先点击发光的黄色种子袋发射器');

    const sentCmds = [];
    let pollCount = 0;
    const fakePhone = {
      startClip() {
        return {
          stop() {},
          async finish() {
            return {
              h264: Buffer.concat([Buffer.from([0, 0, 0, 1, 0x67]), Buffer.alloc(6000, 0x11)]),
              game: game.id,
              seconds: 12,
              width: 368,
              height: 640,
              truncated: false,
            };
          },
        };
      },
      async sendV6Control(cmd, opts) {
        sentCmds.push({ cmd, opts });
        return { ok: true, cmd };
      },
      async readV6Session() {
        pollCount++;
        const sid = sentCmds[0]?.opts?.sessionId;
        return {
          version: 'v6.1.0-native',
          sessionId: sid,
          state: pollCount >= 2 ? 'completed' : 'running',
          gameId: game.id,
          model: 'gpt-5.4',
          stepsExecuted: 3,
          actionsSent: 3,
          actionsConfirmed: 3,
          coreConfirmed: 2,
          metaConfirmed: 1,
          vlmCalls: 2,
          tier0Hits: 1,
          tier1Hits: 0,
          stopReason: 'max_steps',
          lastScene: 'board',
          progress: 'Lv.2 · 体力96',
          activities: ['冬季甜点挑战'],
          hasPairShots: true,
          hasEventShot: true,
          steps: [
            { step: 1, tier: 'vlm', scene: 'tutorial', action: 'tap', coords: [500, 580, -1, -1], verified: true, thought: '点黄色种子袋产出食材', vlmMs: 1900 },
            { step: 2, tier: 'vlm', scene: 'board', action: 'drag', coords: [420, 540, 520, 540], verified: true, thought: '合并两个辣椒', vlmMs: 2100 },
            { step: 3, tier: 'tier0', scene: 'board', action: 'drag', coords: [320, 620, 420, 620], verified: true, thought: '连击合并番茄', vlmMs: 0 },
          ],
        };
      },
      async pullV6Png(name) {
        assert.ok(['before.png', 'after.png', 'event.png'].includes(name));
        return FAKE_PNG;
      },
    };

    const res = await runV6HybridTurn({
      phone: fakePhone,
      game,
      memory,
      telemetry,
      maxSteps: 3,
      sleep: async () => {},
      pollIntervalMs: 1,
      qwenAuditFn: async ({ pngBuf }) => {
        assert.equal(pngBuf, FAKE_PNG);
        return {
          model: 'qwen3-vl-plus',
          ms: 820,
          costMicros: 8000,
          progress: { level: 'Lv.2', metaGoal: 'Serve Tomato', resources: '体力96' },
          event: { name: '冬季甜点挑战', kind: 'event', countdown: '3d' },
          summaryZh: '手机端 GPT-5.4 连续完成种子袋产出与2次合成',
          nextHint: '继续合成高阶蔬菜并交付顶部顾客订单',
        };
      },
    });

    assert.equal(res.pilotVersion, HYBRID_PILOT_VERSION);
    assert.equal(res.mode, 'v6-hybrid');
    assert.equal(res.actionsConfirmed, 3);
    assert.equal(res.phoneModel, 'gpt-5.4');
    assert.equal(res.qwenManager.event.name, '冬季甜点挑战');

    // Verify start broadcast forwarded prior Qwen manager hint to phone!
    assert.equal(sentCmds[0].cmd, 'start');
    assert.match(sentCmds[0].opts.hint, /黄色种子袋/);

    // Verify memory persisted core merges, live-ops event, progress, and new Qwen strategy hint
    const gMem = memory.game('yumtopia');
    assert.equal(gMem.mergesConfirmed, 2);
    assert.equal(gMem.coreConfirmed, 2);
    assert.equal(gMem.progress.level, 'Lv.2');
    assert.ok(gMem.events.some(e => e.name === '冬季甜点挑战'));
    assert.ok(gMem.tips.some(t => t.text.includes('交付顶部顾客订单')));

    // Verify telemetry persisted Before/After pair & clip
    assert.ok(telemetry.data.latestStepShotPair?.before?.file);
    assert.ok(telemetry.data.latestStepShotPair?.after?.file);
    assert.equal(telemetry.data.latestClip?.file, 'latest-clip.h264');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
