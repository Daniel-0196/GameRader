// HK Server Qwen3-VL-Plus Post-Session Manager (Hybrid 1+2 Control Plane).
// Runs ONCE per completed on-device RadarPilot-v6 session (~¥0.008/session from HK DashScope vault):
//   1. Extracts structured Chinese game progress (level, resources, objective)
//   2. Identifies any newly spotted live-ops events / passes / limited-time banners
//   3. Diagnoses stalls/blockers and writes a concise Chinese `nextHint` fed directly into
//      the mobile OpenAI agent on the next scheduled rotation!
import { budgetStatus, reserveBudget, settleBudget } from '../budget.mjs';
import { DEFAULT_VAULT, HK_ENDPOINT, HK_MODEL, readVaultKey } from './vlm.mjs';

const MANAGER_SYSTEM_PROMPT = `You are the RadarPilot Cloud Manager (HK Qwen3-VL-Plus) supervising an autonomous mobile game agent.
You receive the final gameplay screenshot (or newly spotted event popup) and a compact summary of the session just completed on the phone.
Output ONLY ONE compact valid JSON object (no markdown):
{
  "progress": {"level": "Lv.X or null", "meta_goal": "short goal or null", "resources": "energy/coins/gems or null"},
  "event": {"name": "short event/pass/tournament title", "kind": "event|album|season|offer|milestone", "countdown": "time left or null"} | null,
  "summary_zh": "1句中文总结本局推进与当前状态（<=36字）",
  "next_hint": "给手机端视觉AI下一局的1句具体中文策略提示（<=45字，例如优先点发射器/领活动奖/切换城建）"
}`;

export function parseQwenManagerJson(rawText) {
  let s = String(rawText || '').trim();
  if (s.startsWith('```')) {
    s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  }
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  let obj;
  try {
    obj = JSON.parse(s.slice(a, b + 1));
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;

  const cleanStr = (v, max) => {
    if (typeof v !== 'string') return null;
    const t = v.replace(/\s+/g, ' ').trim().slice(0, max);
    if (!t || /^null$|^none$/i.test(t)) return null;
    return t;
  };

  let progress = null;
  if (obj.progress && typeof obj.progress === 'object') {
    const level = cleanStr(obj.progress.level, 32);
    const metaGoal = cleanStr(obj.progress.meta_goal || obj.progress.metaGoal, 48);
    const resources = cleanStr(obj.progress.resources, 48);
    if (level || metaGoal || resources) progress = { level, metaGoal, resources };
  }

  let event = null;
  if (obj.event && typeof obj.event === 'object') {
    const name = cleanStr(obj.event.name, 48);
    if (name) {
      const kind = ['event', 'album', 'season', 'offer', 'milestone'].includes(obj.event.kind) ? obj.event.kind : 'event';
      event = { name, kind, countdown: cleanStr(obj.event.countdown, 24) };
    }
  }

  return {
    progress,
    event,
    summaryZh: cleanStr(obj.summary_zh, 60) || '',
    nextHint: cleanStr(obj.next_hint, 80) || '',
  };
}

/**
 * Run a single low-cost (~¥0.008) HK Qwen3-VL-Plus audit on the completed mobile session.
 * Never throws; returns null cleanly if DashScope budget/key is unavailable.
 */
export async function runQwenManagerAudit({
  game,
  v6Session,
  pngBuf,
  vault = DEFAULT_VAULT,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15_000,
}) {
  if (!Buffer.isBuffer(pngBuf) || pngBuf.length < 64) return null;
  let key;
  try {
    const b = budgetStatus(vault);
    if (!b.canReserve || b.reservedMicros > 0) return null;
    key = readVaultKey(vault);
  } catch {
    return null;
  }

  const reservation = reserveBudget(vault, { purpose: `qwen-mgr:${game.id}`, reserveMicros: 25_000 });
  if (!reservation?.ok) return null;

  const t0 = performance.now();
  let settled = false;
  try {
    const stepsBrief = (v6Session.steps || [])
      .slice(-6)
      .map(s => `${s.action}:${s.verified ? 'OK' : 'FAIL'}(${String(s.thought || '').slice(0, 20)})`)
      .join(' | ');
    const userText = [
      `Game: ${game.name} (${game.genre})`,
      `Phone AI (${v6Session.model || 'OpenAI'}) just finished: ${v6Session.actionsConfirmed || 0}/${v6Session.stepsExecuted || 0} confirmed (core=${v6Session.coreConfirmed || 0}, meta=${v6Session.metaConfirmed || 0}), stop=${v6Session.stopReason || 'done'}.`,
      v6Session.progress ? `Phone-read progress: ${v6Session.progress}` : '',
      v6Session.activities?.length ? `Phone-spotted activities: ${v6Session.activities.join(', ')}` : '',
      stepsBrief ? `Recent steps: ${stepsBrief}` : '',
      'Audit the screenshot for exact progress, live-ops events/popups, and give 1 concrete next_hint.',
    ].filter(Boolean).join('\n');

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let resp;
    try {
      resp = await fetchImpl(HK_ENDPOINT, {
        method: 'POST',
        signal: ctrl.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${key}`,
        },
        body: JSON.stringify({
          model: HK_MODEL,
          temperature: 0,
          max_tokens: 240,
          messages: [
            { role: 'system', content: MANAGER_SYSTEM_PROMPT },
            {
              role: 'user',
              content: [
                { type: 'image_url', image_url: { url: `data:image/png;base64,${pngBuf.toString('base64')}` } },
                { type: 'text', text: userText },
              ],
            },
          ],
        }),
      });
    } finally {
      clearTimeout(timer);
    }

    if (!resp.ok) {
      settleBudget(vault, reservation.id, { status: 'failed', actualMicros: 0 });
      settled = true;
      return null;
    }
    const json = await resp.json();
    const u = json?.usage || {};
    const promptTok = Number(u.prompt_tokens) || 600;
    const compTok = Number(u.completion_tokens) || 120;
    const costMicros = Math.round(promptTok * 0.001 + compTok * 0.008) * 10; // ~¥0.008/call
    settleBudget(vault, reservation.id, {
      status: 'committed',
      actualMicros: Math.max(1000, costMicros),
      promptTokens: promptTok,
      completionTokens: compTok,
    });
    settled = true;

    const raw = json?.choices?.[0]?.message?.content || '';
    const parsed = parseQwenManagerJson(raw);
    if (!parsed) return null;
    return {
      ...parsed,
      model: HK_MODEL,
      ms: Math.round(performance.now() - t0),
      costMicros: Math.max(1000, costMicros),
    };
  } catch {
    if (!settled) {
      try { settleBudget(vault, reservation.id, { status: 'failed', actualMicros: 0 }); } catch { /* ignore */ }
    }
    return null;
  }
}
