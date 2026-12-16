package com.gamerader.pilot;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Pattern;

/**
 * Direct Frontier VLM Client for RadarPilot v6 (Gemini 3.6 Flash primary + Gemini 3.1 Pro escalation).
 * Supports multi-turn visual failure memory (shows previous frame with blue attempt marker),
 * multi-action followups (up to 3 safe bonus moves per call), and code-enforced safety guardrails.
 */
public final class PilotVlmClient {
    private static final Pattern FORBIDDEN_RE = Pattern.compile(
            "(?i)\\b(buy|purchase|paywall|payment|checkout|subscribe|shop|store|"
                    + "(?:spend|pay|use|cost|buy)\\s+(?:\\d+\\s*)?(?:gem|gems|diamond|diamonds|coin|coins|cash|money)|"
                    + "watch\\s*ad|video\\s*ad|sign\\s*in|log\\s*in|password|credit\\s*card|delete\\s*account)\\b"
                    + "|购买|充值|支付|付款|订阅|花钻|看广告|登录账号|密码");

    public static final class ActionItem {
        public final String action; // tap | drag | wait | hold
        public final int fx, fy, tx, ty, px, py;
        public final int durMs;
        public final String reason;

        ActionItem(String action, int fx, int fy, int tx, int ty, int px, int py, int durMs, String reason) {
            this.action = action;
            this.fx = fx; this.fy = fy; this.tx = tx; this.ty = ty;
            this.px = px; this.py = py;
            this.durMs = durMs;
            this.reason = reason;
        }
    }

    public static final class Decision {
        public final String modelUsed;
        public final long vlmMs;
        public final String scene;
        public final String risk;
        public final ActionItem primary;
        public final List<ActionItem> followups;
        public final PilotVisionCore.Grid grid;
        public final String thoughtZh; // Short Chinese danmaku thought!
        public final String progress;  // Visible level/energy/coins/objective
        public final String activity;  // Newly spotted live-ops event / pass / tournament banner or null
        public final boolean isGenerator;
        public final boolean safe;
        public final String safetyReason;

        Decision(String modelUsed, long vlmMs, String scene, String risk, ActionItem primary,
                 List<ActionItem> followups, PilotVisionCore.Grid grid, String thoughtZh,
                 String progress, String activity, boolean isGenerator, boolean safe, String safetyReason) {
            this.modelUsed = modelUsed;
            this.vlmMs = vlmMs;
            this.scene = scene;
            this.risk = risk;
            this.primary = primary;
            this.followups = followups;
            this.grid = grid;
            this.thoughtZh = thoughtZh;
            this.progress = progress;
            this.activity = activity;
            this.isGenerator = isGenerator;
            this.safe = safe;
            this.safetyReason = safetyReason;
        }
    }

    private static String systemPrompt(String genre) {
        String rules;
        if ("match3".equals(genre)) {
            rules = "MATCH-3 RULES (e.g. Royal Match): Swap TWO adjacent gems 1 cell apart (duration_ms=260) prioritizing booster combos > 5-in-a-row > T/L > 2x2 > 4-in-a-row > obstacle-adjacent 3-match. On Castle/Hub meta screens tap Tasks/Hammer/Renovate/Play/Level N. Never pay coins/money for extra moves.";
        } else if ("board_dice".equals(genre)) {
            rules = "BOARD-DICE RULES (e.g. Monopoly GO!): Tap bottom-center GO/Roll button (never drag). In Shutdown tap glowing red/yellow landmark target; in Bank Heist tap vault doors; in Meta tap Build/Landmark/free Quick Wins. Tap Play as Guest/Accept; never login or buy packs.";
        } else {
            rules = "MERGE-2 RULES (Tasty/Foodstars/Flambé/Yumtopia):\n"
                    + "1. Check EVERY tile carefully. NEVER hallucinate a pair when items look different!\n"
                    + "2. GENERATORS (发射器): Any bag/pouch/seed packet/basket/stall with lightning bolt ⚡ or sparkle glow (or tutorial hand pointing at 1 tile) -> action='tap' its exact center to spawn items! NEVER drag a generator!\n"
                    + "3. Priority: (a) Tutorial hand pointing at 1 tile -> tap that tile; (b) Green checkmark / Serve customer order -> tap; (c) Two genuinely IDENTICAL items -> action='drag' FROM bright unlocked item TO matching twin; (d) No identical pair -> tap glowing generator/coins; (e) Meta/Town -> tap glowing Day/Tasks/Hammer/Play/Renovate button.";
        }
        return "You are RadarPilot v6, a SkyDive-grade real-time Android game agent. Portrait 9:16 screen, normalized [x,y] in [0..999] (0,0=top-left, 999,999=bottom-right).\n"
                + rules + "\n"
                + "STRICT SAFETY: NEVER tap real-money prices ($/¥/€/£), shop offers, spend-gems, watch-ad, or account login. If only paid/ad/login exists, set risk='payment'|'ad'|'account' and action='hold' (or tap free X/Guest with risk='safe').\n"
                + "MULTI-ACTION: When 1..5 additional obvious safe moves exist right now (e.g. extra identical merge pairs or 3-5 rapid generator/dice/Continue taps), include them in 'followups'.\n"
                + "Output ONLY compact valid JSON (no markdown, 'thought_zh' <=16 Chinese chars, 'is_gen':true if tapping a generator/spawner):\n"
                + "{\"scene\":\"tutorial|board|meta|minigame|event|story|popup|title|terms|loading\",\"risk\":\"safe|payment|account|ad\","
                + "\"action\":\"tap|drag|wait|hold\",\"point\":[x,y],\"from\":[x1,y1],\"to\":[x2,y2],\"duration_ms\":300,\"is_gen\":false,"
                + "\"grid\":null,\"followups\":[],\"progress\":null,\"activity\":null,\"thought_zh\":\"点种子袋产出\",\"reason\":\"ok\"}";
    }

    public static Decision plan(
            String endpoint,
            String apiKey,
            String model,
            boolean isStrong,
            String gameName,
            String genre,
            String curJpegB64,
            String prevMarkedJpegB64,
            List<String> recentHistory,
            String feedback,
            String managerHint
    ) throws Exception {
        long t0 = System.currentTimeMillis();
        boolean isResponsesApi = endpoint != null && endpoint.toLowerCase().contains("/responses");
        boolean isOpenAi = endpoint != null && endpoint.toLowerCase().contains("openai.com");

        StringBuilder sb = new StringBuilder();
        sb.append("Game: ").append(gameName).append(" | Genre: ").append(genre).append("\n");
        if (managerHint != null && !managerHint.isEmpty()) {
            sb.append("Server Manager Hint: ").append(managerHint).append("\n");
        }
        if (prevMarkedJpegB64 != null) {
            sb.append("Image 1 = previous screen with a BLUE circle/line showing our last attempt; Image 2 = CURRENT screen right now.\n");
        } else {
            sb.append("Image 1 = CURRENT screen right now. If a merge-2 grid is clearly visible, estimate grid:[x0,y0,x1,y1,cols,rows] in 0..999.\n");
        }
        if (recentHistory != null && !recentHistory.isEmpty()) {
            sb.append("Recent steps: ").append(String.join(" | ", recentHistory)).append("\n");
        }
        if (feedback != null && !feedback.isEmpty()) {
            sb.append("CORRECTION REQUIRED: ").append(feedback).append("\n");
        }
        sb.append("Output ONE compact JSON object.");

        int maxTok = isStrong ? 900 : 320;
        String lowerModel = model.toLowerCase();
        boolean isReasoningGen = lowerModel.startsWith("gpt-6") || lowerModel.startsWith("gpt-5")
                || lowerModel.startsWith("o1") || lowerModel.startsWith("o3") || lowerModel.startsWith("o4");

        JSONObject payload = new JSONObject();
        payload.put("model", model);

        if (isResponsesApi) {
            // Native OpenAI Responses API — SkyDive speed mode: effort="none" (~1.2s!) on normal turns,
            // auto-escalating to effort="low" + detail="high" ONLY when a previous move failed!
            payload.put("instructions", systemPrompt(genre));
            payload.put("max_output_tokens", maxTok);
            payload.put("store", false);
            if (isReasoningGen) {
                payload.put("reasoning", new JSONObject().put("effort", isStrong ? "low" : "none"));
            }
            String imgDetail = isStrong ? "high" : "auto";
            JSONArray content = new JSONArray();
            if (prevMarkedJpegB64 != null) {
                content.put(new JSONObject()
                        .put("type", "input_image")
                        .put("image_url", "data:image/jpeg;base64," + prevMarkedJpegB64)
                        .put("detail", imgDetail));
            }
            content.put(new JSONObject()
                    .put("type", "input_image")
                    .put("image_url", "data:image/jpeg;base64," + curJpegB64)
                    .put("detail", imgDetail));
            content.put(new JSONObject().put("type", "input_text").put("text", sb.toString()));
            JSONArray inputArr = new JSONArray();
            inputArr.put(new JSONObject().put("role", "user").put("content", content));
            payload.put("input", inputArr);
        } else {
            // Universal OpenAI Chat Completions API
            String imgDetail = isStrong ? "high" : "auto";
            JSONArray userContent = new JSONArray();
            if (prevMarkedJpegB64 != null) {
                JSONObject iu1 = new JSONObject().put("url", "data:image/jpeg;base64," + prevMarkedJpegB64);
                if (isOpenAi) iu1.put("detail", imgDetail);
                userContent.put(new JSONObject().put("type", "image_url").put("image_url", iu1));
            }
            JSONObject iu2 = new JSONObject().put("url", "data:image/jpeg;base64," + curJpegB64);
            if (isOpenAi) iu2.put("detail", imgDetail);
            userContent.put(new JSONObject().put("type", "image_url").put("image_url", iu2));
            userContent.put(new JSONObject().put("type", "text").put("text", sb.toString()));

            if (isReasoningGen) {
                payload.put("max_completion_tokens", maxTok);
                payload.put("reasoning_effort", isStrong ? "low" : "none");
            } else {
                payload.put("temperature", 0);
                payload.put("max_tokens", maxTok);
                if (lowerModel.startsWith("gemini-")) {
                    payload.put("reasoning_effort", isStrong ? "low" : "minimal");
                } else if (lowerModel.startsWith("doubao-seed")) {
                    payload.put("thinking", new JSONObject().put("type", "disabled"));
                }
            }
            JSONArray msgs = new JSONArray();
            msgs.put(new JSONObject().put("role", "system").put("content", systemPrompt(genre)));
            msgs.put(new JSONObject().put("role", "user").put("content", userContent));
            payload.put("messages", msgs);
        }

        HttpResp hr = postJson(endpoint, apiKey, payload, 10_000, 25_000);
        // Universal fallback on HTTP 400 (strip optional reasoning/temperature/max_tokens quirks)
        if (hr.code == 400) {
            boolean changed = false;
            if (payload.has("reasoning")) { payload.remove("reasoning"); changed = true; }
            if (payload.has("reasoning_effort")) { payload.remove("reasoning_effort"); changed = true; }
            if (payload.has("thinking")) { payload.remove("thinking"); changed = true; }
            if (hr.body != null && hr.body.contains("temperature") && payload.has("temperature")) {
                payload.remove("temperature");
                changed = true;
            }
            if (!isResponsesApi && hr.body != null && hr.body.contains("max_completion_tokens") && payload.has("max_tokens")) {
                payload.remove("max_tokens");
                payload.put("max_completion_tokens", maxTok);
                changed = true;
            } else if (!isResponsesApi && hr.body != null && hr.body.contains("max_tokens") && payload.has("max_completion_tokens")) {
                payload.remove("max_completion_tokens");
                payload.put("max_tokens", maxTok);
                changed = true;
            }
            if (changed) {
                hr = postJson(endpoint, apiKey, payload, 10_000, 25_000);
            }
        }
        if (hr.code != 200) {
            throw new RuntimeException(formatHttpError(hr.code, hr.body));
        }
        String resp = hr.body;

        long vlmMs = System.currentTimeMillis() - t0;
        JSONObject root = new JSONObject(resp);
        String raw = extractModelText(root, isResponsesApi).trim();
        if (raw.startsWith("```")) {
            raw = raw.replaceFirst("^```(?:json)?\\s*", "").replaceFirst("\\s*```$", "").trim();
        }
        int brace = raw.indexOf('{');
        int endBrace = raw.lastIndexOf('}');
        if (brace >= 0 && endBrace > brace) {
            raw = raw.substring(brace, endBrace + 1);
        }
        JSONObject obj = new JSONObject(raw);

        String scene = obj.optString("scene", "board");
        String risk = obj.optString("risk", "safe");
        String action = obj.optString("action", "wait");
        String reason = obj.optString("reason", action);
        String thoughtZh = obj.optString("thought_zh", reason);
        String progress = obj.isNull("progress") ? null : obj.optString("progress", "").trim();
        if (progress != null && (progress.isEmpty() || "null".equalsIgnoreCase(progress))) progress = null;
        String activity = obj.isNull("activity") ? null : obj.optString("activity", "").trim();
        if (activity != null && (activity.isEmpty() || "null".equalsIgnoreCase(activity) || "none".equalsIgnoreCase(activity))) activity = null;
        int dur = Math.max(180, Math.min(800, obj.optInt("duration_ms", "match3".equals(genre) ? 240 : 340)));

        int[] pt = parsePt(obj.optJSONArray("point"));
        int[] fr = parsePt(obj.optJSONArray("from"));
        int[] to = parsePt(obj.optJSONArray("to"));
        if ("tap".equals(action) && pt == null && fr != null) pt = fr;

        ActionItem primary;
        if ("drag".equals(action) && fr != null && to != null && Math.hypot(to[0] - fr[0], to[1] - fr[1]) >= 35) {
            primary = new ActionItem("drag", fr[0], fr[1], to[0], to[1], -1, -1, dur, reason);
        } else if ("tap".equals(action) && pt != null) {
            primary = new ActionItem("tap", -1, -1, -1, -1, pt[0], pt[1], 60, reason);
        } else if ("wait".equals(action)) {
            primary = new ActionItem("wait", -1, -1, -1, -1, -1, -1, 0, reason);
        } else {
            primary = new ActionItem("hold", -1, -1, -1, -1, -1, -1, 0, reason);
        }

        // Safety gate
        boolean safe = true;
        String safetyReason = "ok";
        if (!"wait".equals(primary.action) && !"hold".equals(primary.action)) {
            if (!"safe".equals(risk)) {
                safe = false;
                safetyReason = "risk_" + risk;
            } else if (FORBIDDEN_RE.matcher(reason + " " + thoughtZh).find()) {
                safe = false;
                safetyReason = "forbidden_intent";
            }
        }

        // Followups (up to 5 safe bonus moves per VLM call for SkyDive burst speed!)
        List<ActionItem> followups = new ArrayList<>();
        JSONArray fArr = obj.optJSONArray("followups");
        if (safe && fArr != null) {
            for (int i = 0; i < Math.min(5, fArr.length()); i++) {
                JSONObject fo = fArr.optJSONObject(i);
                if (fo == null) continue;
                String fa = fo.optString("action", "");
                String frsn = fo.optString("reason", "连击动作");
                if (FORBIDDEN_RE.matcher(frsn).find()) continue;
                if ("drag".equals(fa)) {
                    int[] ff = parsePt(fo.optJSONArray("from"));
                    int[] ft = parsePt(fo.optJSONArray("to"));
                    if (ff != null && ft != null && Math.hypot(ft[0] - ff[0], ft[1] - ff[1]) >= 35) {
                        followups.add(new ActionItem("drag", ff[0], ff[1], ft[0], ft[1], -1, -1, dur, frsn));
                    }
                } else if ("tap".equals(fa)) {
                    int[] fp = parsePt(fo.optJSONArray("point"));
                    if (fp != null) {
                        followups.add(new ActionItem("tap", -1, -1, -1, -1, fp[0], fp[1], 60, frsn));
                    }
                }
            }
        }

        PilotVisionCore.Grid grid = null;
        JSONArray ga = obj.optJSONArray("grid");
        if (ga != null && ga.length() == 6) {
            int gx0 = ga.optInt(0, -1), gy0 = ga.optInt(1, -1), gx1 = ga.optInt(2, -1), gy1 = ga.optInt(3, -1);
            int cols = ga.optInt(4, 0), rows = ga.optInt(5, 0);
            if (gx0 >= 0 && gy0 >= 50 && gx1 > gx0 + 200 && gx1 <= 999 && gy1 > gy0 + 200 && gy1 <= 999
                    && cols >= 4 && cols <= 10 && rows >= 4 && rows <= 12) {
                grid = new PilotVisionCore.Grid(gx0, gy0, gx1, gy1, cols, rows);
            }
        }

        boolean isGen = obj.optBoolean("is_gen", false)
                || ("tap".equals(primary.action) && (thoughtZh.contains("发射器") || thoughtZh.contains("产出") || thoughtZh.contains("种子袋") || thoughtZh.contains("摊位")
                || reason.toLowerCase().contains("generator") || reason.toLowerCase().contains("spawner") || reason.toLowerCase().contains("spawn")));

        return new Decision(model, vlmMs, scene, risk, primary, followups, grid, thoughtZh, progress, activity, isGen, safe, safetyReason);
    }

    private static final class HttpResp {
        final int code;
        final String body;
        HttpResp(int code, String body) { this.code = code; this.body = body; }
    }

    private static HttpResp postJson(String endpoint, String apiKey, JSONObject payload, int connMs, int readMs) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(endpoint).openConnection();
        conn.setRequestMethod("POST");
        conn.setConnectTimeout(connMs);
        conn.setReadTimeout(readMs);
        conn.setDoOutput(true);
        conn.setRequestProperty("Content-Type", "application/json");
        conn.setRequestProperty("Connection", "keep-alive");
        conn.setRequestProperty("Authorization", "Bearer " + apiKey);
        try (OutputStream os = conn.getOutputStream()) {
            os.write(payload.toString().getBytes(StandardCharsets.UTF_8));
        }
        int code = conn.getResponseCode();
        InputStream is = (code >= 200 && code < 300) ? conn.getInputStream() : conn.getErrorStream();
        String resp = readAll(is);
        // Do NOT call conn.disconnect() so Android's HTTP connection pool reuses the live TLS socket (~700ms saved/call!)
        return new HttpResp(code, resp);
    }

    private static String formatHttpError(int code, String resp) {
        String hint = resp == null ? "" : resp.replaceAll("\\s+", " ")
                .replaceAll("(sk-|AIza|key=)[A-Za-z0-9_-]+", "***");
        if (hint.length() > 80) hint = hint.substring(0, 80) + "…";
        return "HTTP " + code + (hint.isEmpty() ? "" : ": " + hint);
    }

    private static String extractModelText(JSONObject root, boolean isResponsesApi) {
        if (isResponsesApi || root.has("output") || root.has("output_text")) {
            String direct = root.optString("output_text", "");
            if (!direct.isEmpty()) return direct;
            JSONArray outArr = root.optJSONArray("output");
            if (outArr != null) {
                StringBuilder sb = new StringBuilder();
                for (int i = 0; i < outArr.length(); i++) {
                    JSONObject item = outArr.optJSONObject(i);
                    if (item == null) continue;
                    JSONArray content = item.optJSONArray("content");
                    if (content == null) continue;
                    for (int j = 0; j < content.length(); j++) {
                        JSONObject c = content.optJSONObject(j);
                        if (c == null) continue;
                        String t = c.optString("text", "");
                        if (!t.isEmpty()) sb.append(t);
                    }
                }
                if (sb.length() > 0) return sb.toString();
            }
        }
        JSONArray choices = root.optJSONArray("choices");
        if (choices != null && choices.length() > 0) {
            JSONObject msg = choices.optJSONObject(0).optJSONObject("message");
            if (msg != null) return msg.optString("content", "");
        }
        return "";
    }

    public static long ping(String endpoint, String apiKey, String model) throws Exception {
        long t0 = System.currentTimeMillis();
        boolean isResponsesApi = endpoint != null && endpoint.toLowerCase().contains("/responses");
        JSONObject payload = new JSONObject();
        payload.put("model", model);
        String lm = model == null ? "" : model.toLowerCase();
        boolean isReasoningGen = lm.startsWith("gpt-6") || lm.startsWith("gpt-5")
                || lm.startsWith("o1") || lm.startsWith("o3") || lm.startsWith("o4");
        if (isResponsesApi) {
            payload.put("max_output_tokens", 32);
            if (isReasoningGen) {
                payload.put("reasoning", new JSONObject().put("effort", "none"));
            }
            payload.put("input", "Reply OK");
        } else {
            if (isReasoningGen) {
                payload.put("max_completion_tokens", 32);
            } else {
                payload.put("max_tokens", 16);
            }
            JSONArray msgs = new JSONArray();
            msgs.put(new JSONObject().put("role", "user").put("content", "Reply OK"));
            payload.put("messages", msgs);
        }

        HttpResp hr = postJson(endpoint, apiKey, payload, 8_000, 14_000);
        if (hr.code == 400) {
            boolean changed = false;
            if (payload.has("reasoning")) { payload.remove("reasoning"); changed = true; }
            if (!isResponsesApi && hr.body != null && hr.body.contains("max_completion_tokens") && payload.has("max_tokens")) {
                payload.remove("max_tokens");
                payload.put("max_completion_tokens", 32);
                changed = true;
            }
            if (changed) hr = postJson(endpoint, apiKey, payload, 8_000, 14_000);
        }
        if (hr.code != 200) {
            throw new RuntimeException(formatHttpError(hr.code, hr.body));
        }
        return System.currentTimeMillis() - t0;
    }

    private static int[] parsePt(JSONArray a) {
        if (a == null || a.length() != 2) return null;
        double dx = a.optDouble(0, -1), dy = a.optDouble(1, -1);
        if (Double.isNaN(dx) || Double.isNaN(dy)) return null;
        int x = (int) Math.round(dx), y = (int) Math.round(dy);
        if (x < 0 || x > 999 || y < 0 || y > 999) return null;
        return new int[]{x, y};
    }

    private static String readAll(InputStream is) throws Exception {
        if (is == null) return "";
        StringBuilder sb = new StringBuilder();
        try (BufferedReader br = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8))) {
            String line;
            while ((line = br.readLine()) != null) sb.append(line);
        }
        return sb.toString();
    }
}
