package com.gamerader.pilot;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.media.projection.MediaProjectionManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.widget.AdapterView;
import android.widget.ArrayAdapter;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Spinner;
import android.widget.TextView;
import android.widget.Toast;

/**
 * Clean dark-mode configuration & 3-step permission setup screen for RadarPilot v6.
 * Built for personal API keys (Google Gemini AI Studio, OpenRouter, Volcano Ark, OpenAI, DashScope, Custom).
 * Stores API Key locally in MODE_PRIVATE SharedPreferences (never logged or exported).
 */
public final class MainActivity extends Activity {
    private static final int REQ_CAPTURE = 6060;
    private static volatile boolean visible = false;

    public static boolean isVisible() {
        return visible;
    }

    private static final String[] PROVIDER_LABELS = new String[]{
            "OpenAI 官方 · SkyDive 同款 gpt-6.1-terra (Responses API)",
            "OpenAI 官方 · Chat Completions (gpt-6.1-terra / gpt-5.4)",
            "Google AI Studio（个人 Gemini · 香港直连）",
            "OpenRouter（一个个人 Key 切 Terra/Gemini/豆包）",
            "火山引擎方舟（个人豆包视觉 · 支付宝充值）",
            "阿里云百炼 DashScope（个人千问）",
            "自定义 OpenAI 兼容接口"
    };
    private static final String[][] PROVIDER_PRESETS = new String[][]{
            {"https://api.openai.com/v1/responses", "gpt-6.1-terra", "gpt-6.1-terra"},
            {"https://api.openai.com/v1/chat/completions", "gpt-6.1-terra", "gpt-6.1-sol"},
            {"https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", "gemini-2.5-flash", "gemini-2.5-pro"},
            {"https://openrouter.ai/api/v1/chat/completions", "openai/gpt-6.1-terra", "google/gemini-2.5-pro"},
            {"https://ark.cn-beijing.volces.com/api/v3/chat/completions", "doubao-seed-1-6-vision-250815", "doubao-seed-2-0-pro"},
            {"https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions", "qwen-vl-max-latest", "qwen-vl-max-latest"},
            {null, null, null}
    };

    private static final String[] GENRES = new String[]{"merge2", "match3", "board_dice"};
    private static final String[] GENRE_LABELS = new String[]{
            "merge2 · 二合 (Tasty/Foodstars/Flambé/Yumtopia)",
            "match3 · 三消 (Royal Match)",
            "board_dice · 大富翁 (Monopoly GO!)"
    };

    private TextView overlayStatus;
    private TextView a11yStatus;
    private TextView serviceStatus;
    private Button startBtn;
    private Button stopBtn;

    private Spinner providerSpinner;
    private EditText endpointEt;
    private EditText apiKeyEt;
    private EditText fastModelEt;
    private EditText strongModelEt;
    private Spinner genreSpinner;
    private boolean spinnerInitialized = false;

    private float dp;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        dp = getResources().getDisplayMetrics().density;

        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(Color.parseColor("#0B1120"));

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(18), dp(26), dp(18), dp(36));
        scroll.addView(root);

        // Header
        TextView title = new TextView(this);
        title.setText("RadarPilot v6.4 像素精准版");
        title.setTextColor(Color.parseColor("#F8FAFC"));
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 24f);
        title.getPaint().setFakeBoldText(true);
        root.addView(title);

        TextView subtitle = new TextView(this);
        subtitle.setText("端侧 OpenAI 极速操控 · 云端 Qwen 24h 管家 · 弹幕 + 蓝色拖尾");
        subtitle.setTextColor(Color.parseColor("#7DD3FC"));
        subtitle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        subtitle.setPadding(0, dp(4), 0, dp(16));
        root.addView(subtitle);

        // Card 1: 3-Step Permissions & Engine Control
        LinearLayout permCard = makeCard();
        root.addView(permCard);
        permCard.addView(sectionHeader("启动清单（3步完成）"));

        overlayStatus = statusLine();
        permCard.addView(overlayStatus);
        Button overlayBtn = makeButton("1. 开启悬浮窗权限（弹幕与蓝色触控拖尾）", "#1E293B", "#38BDF8");
        overlayBtn.setOnClickListener(v -> {
            Intent i = new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                    Uri.parse("package:" + getPackageName()));
            startActivity(i);
        });
        permCard.addView(overlayBtn);

        a11yStatus = statusLine();
        permCard.addView(a11yStatus);
        Button a11yBtn = makeButton("2. 开启「RadarPilot 极速触控引擎」无障碍", "#1E293B", "#38BDF8");
        a11yBtn.setOnClickListener(v -> startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)));
        permCard.addView(a11yBtn);

        serviceStatus = statusLine();
        permCard.addView(serviceStatus);
        startBtn = makeButton("3. 授权实时看图并启动悬浮球 ▶", "#0284C7", "#7DD3FC");
        startBtn.setOnClickListener(v -> onStartEngineClicked());
        permCard.addView(startBtn);

        stopBtn = makeButton("停止 RadarPilot v6 引擎", "#3B1222", "#FB7185");
        stopBtn.setOnClickListener(v -> {
            Intent stop = new Intent(this, PilotAgentService.class);
            stop.setAction(PilotAgentService.ACTION_STOP);
            startService(stop);
            stopBtn.postDelayed(this::refreshStatus, 250);
        });
        permCard.addView(stopBtn);

        // Card 2: Model & Gateway Config
        LinearLayout cfgCard = makeCard();
        LinearLayout.LayoutParams cfgLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        cfgLp.topMargin = dp(14);
        cfgCard.setLayoutParams(cfgLp);
        root.addView(cfgCard);
        cfgCard.addView(sectionHeader("个人视觉模型配置（仅存本机私有目录）"));

        SharedPreferences sp = getSharedPreferences(PilotAgentService.PREFS, MODE_PRIVATE);

        cfgCard.addView(fieldLabel("个人 API 服务商预设（选择后自动填地址与模型）"));
        providerSpinner = new Spinner(this);
        ArrayAdapter<String> pAdapter = new ArrayAdapter<>(this, android.R.layout.simple_spinner_dropdown_item, PROVIDER_LABELS);
        providerSpinner.setAdapter(pAdapter);
        int savedProvider = Math.max(0, Math.min(PROVIDER_PRESETS.length - 1, sp.getInt(PilotAgentService.KEY_PROVIDER, 0)));
        providerSpinner.setSelection(savedProvider, false);
        GradientDrawable pBg = new GradientDrawable();
        pBg.setColor(Color.parseColor("#0F172A"));
        pBg.setCornerRadius(dp(10));
        pBg.setStroke(dp(1), Color.parseColor("#334155"));
        providerSpinner.setBackground(pBg);
        providerSpinner.setPadding(dp(8), dp(6), dp(8), dp(6));
        cfgCard.addView(providerSpinner);

        cfgCard.addView(fieldLabel("API 接口地址（原生支持 OpenAI /v1/responses 与 /v1/chat/completions）"));
        endpointEt = makeEditText(sp.getString(PilotAgentService.KEY_ENDPOINT, PilotAgentService.DEFAULT_ENDPOINT), false);
        cfgCard.addView(endpointEt);

        cfgCard.addView(fieldLabel("个人 API Key（本地隐藏存储，粘贴你的 OpenAI sk-proj-... Key）"));
        apiKeyEt = makeEditText(sp.getString(PilotAgentService.KEY_API_KEY, ""), true);
        apiKeyEt.setHint("sk-proj-... (粘贴你的个人 OpenAI Key)");
        apiKeyEt.setHintTextColor(Color.parseColor("#64748B"));
        cfgCard.addView(apiKeyEt);

        cfgCard.addView(fieldLabel("主视觉模型（默认 SkyDive 同款 gpt-6.1-terra · 推理 low · $1/$5 per 1M）"));
        fastModelEt = makeEditText(sp.getString(PilotAgentService.KEY_FAST_MODEL, PilotAgentService.DEFAULT_FAST_MODEL), false);
        cfgCard.addView(fastModelEt);

        cfgCard.addView(fieldLabel("纠错升级模型（失败自动切 medium 推理复盘 · gpt-6.1-terra 或 gpt-6.1-sol）"));
        strongModelEt = makeEditText(sp.getString(PilotAgentService.KEY_STRONG_MODEL, PilotAgentService.DEFAULT_STRONG_MODEL), false);
        cfgCard.addView(strongModelEt);

        providerSpinner.setOnItemSelectedListener(new AdapterView.OnItemSelectedListener() {
            @Override
            public void onItemSelected(AdapterView<?> parent, View view, int pos, long id) {
                if (!spinnerInitialized) {
                    spinnerInitialized = true;
                    return;
                }
                String[] preset = PROVIDER_PRESETS[pos];
                if (preset[0] != null) {
                    endpointEt.setText(preset[0]);
                    fastModelEt.setText(preset[1]);
                    strongModelEt.setText(preset[2]);
                }
            }

            @Override
            public void onNothingSelected(AdapterView<?> parent) {}
        });

        cfgCard.addView(fieldLabel("未识别游戏的默认品类（主流6款游戏自动识别）"));
        genreSpinner = new Spinner(this);
        ArrayAdapter<String> adapter = new ArrayAdapter<>(this, android.R.layout.simple_spinner_dropdown_item, GENRE_LABELS);
        genreSpinner.setAdapter(adapter);
        String savedGenre = sp.getString(PilotAgentService.KEY_GENRE, PilotAgentService.DEFAULT_GENRE);
        for (int i = 0; i < GENRES.length; i++) {
            if (GENRES[i].equals(savedGenre)) genreSpinner.setSelection(i);
        }
        GradientDrawable spBg = new GradientDrawable();
        spBg.setColor(Color.parseColor("#0F172A"));
        spBg.setCornerRadius(dp(10));
        spBg.setStroke(dp(1), Color.parseColor("#334155"));
        genreSpinner.setBackground(spBg);
        genreSpinner.setPadding(dp(8), dp(6), dp(8), dp(6));
        cfgCard.addView(genreSpinner);

        Button saveBtn = makeButton("保存配置", "#1E293B", "#38BDF8");
        saveBtn.setOnClickListener(v -> {
            saveConfig();
            Toast.makeText(this, "配置已保存（Key 已私有存储）", Toast.LENGTH_SHORT).show();
        });
        cfgCard.addView(saveBtn);

        TextView pingStatus = statusLine();
        pingStatus.setText("⚪ 建议先点下方按钮验证云手机与模型连通性");
        pingStatus.setTextColor(Color.parseColor("#94A3B8"));
        cfgCard.addView(pingStatus);

        Button pingBtn = makeButton("🧪 测试模型连通性（确认 Key 与网络）", "#172554", "#60A5FA");
        pingBtn.setOnClickListener(v -> {
            saveConfig();
            String ep = endpointEt.getText().toString().trim();
            String key = apiKeyEt.getText().toString().trim();
            String fast = fastModelEt.getText().toString().trim();
            if (key.isEmpty()) {
                pingStatus.setText("❌ 请先粘贴 API Key");
                pingStatus.setTextColor(Color.parseColor("#FB7185"));
                return;
            }
            pingBtn.setEnabled(false);
            pingStatus.setText("⏳ 正在测试 " + (fast.isEmpty() ? PilotAgentService.DEFAULT_FAST_MODEL : fast) + " …");
            pingStatus.setTextColor(Color.parseColor("#FBBF24"));
            new Thread(() -> {
                try {
                    String m = fast.isEmpty() ? PilotAgentService.DEFAULT_FAST_MODEL : fast;
                    String url = ep.isEmpty() ? PilotAgentService.DEFAULT_ENDPOINT : ep;
                    long ms = PilotVlmClient.ping(url, key, m);
                    runOnUiThread(() -> {
                        pingBtn.setEnabled(true);
                        pingStatus.setText("✅ 连通成功！" + m + " · " + ms + "ms");
                        pingStatus.setTextColor(Color.parseColor("#34D399"));
                    });
                } catch (Throwable err) {
                    String msg = err.getMessage() == null ? err.getClass().getSimpleName() : err.getMessage();
                    runOnUiThread(() -> {
                        pingBtn.setEnabled(true);
                        pingStatus.setText("❌ 连接失败：" + msg);
                        pingStatus.setTextColor(Color.parseColor("#FB7185"));
                    });
                }
            }).start();
        });
        cfgCard.addView(pingBtn);

        TextView tip = new TextView(this);
        tip.setText("使用技巧：启动后切进任意游戏，点屏幕右侧「▶ 开跑」即可看到顶部实时弹幕思考 + GameLab 蓝色触控拖尾；随时点一下暂停，长按悬浮球回到本页。");
        tip.setTextColor(Color.parseColor("#94A3B8"));
        tip.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        tip.setPadding(dp(4), dp(14), dp(4), 0);
        root.addView(tip);

        setContentView(scroll);
    }

    @Override
    protected void onResume() {
        super.onResume();
        visible = true;
        refreshStatus();
    }

    @Override
    protected void onPause() {
        visible = false;
        super.onPause();
    }

    private void refreshStatus() {
        boolean hasOverlay = Settings.canDrawOverlays(this);
        boolean hasA11y = PilotAccessibilityService.isConnected();
        boolean running = PilotAgentService.isServiceRunning();

        overlayStatus.setText(hasOverlay ? "✅ 悬浮窗权限：已开启" : "⚪ 悬浮窗权限：未开启（必选）");
        overlayStatus.setTextColor(Color.parseColor(hasOverlay ? "#38BDF8" : "#FBBF24"));

        a11yStatus.setText(hasA11y ? "✅ 无障碍极速触控：已连接" : "⚪ 无障碍极速触控：未开启（必选）");
        a11yStatus.setTextColor(Color.parseColor(hasA11y ? "#38BDF8" : "#FBBF24"));

        serviceStatus.setText(running
                ? (PilotAgentService.isAgentActive() ? "🚀 引擎状态：正在自主玩游戏中" : "🟢 引擎状态：悬浮球已就绪（切进游戏点▶开跑）")
                : "⚪ 引擎状态：未启动");
        serviceStatus.setTextColor(Color.parseColor(running ? "#34D399" : "#94A3B8"));
        stopBtn.setVisibility(running ? View.VISIBLE : View.GONE);
    }

    private void saveConfig() {
        String ep = endpointEt.getText().toString().trim();
        String key = apiKeyEt.getText().toString().trim();
        String fast = fastModelEt.getText().toString().trim();
        String strong = strongModelEt.getText().toString().trim();
        int idx = Math.max(0, Math.min(GENRES.length - 1, genreSpinner.getSelectedItemPosition()));
        int pIdx = Math.max(0, Math.min(PROVIDER_PRESETS.length - 1, providerSpinner.getSelectedItemPosition()));

        getSharedPreferences(PilotAgentService.PREFS, MODE_PRIVATE).edit()
                .putInt(PilotAgentService.KEY_PROVIDER, pIdx)
                .putString(PilotAgentService.KEY_ENDPOINT, ep.isEmpty() ? PilotAgentService.DEFAULT_ENDPOINT : ep)
                .putString(PilotAgentService.KEY_API_KEY, key)
                .putString(PilotAgentService.KEY_FAST_MODEL, fast.isEmpty() ? PilotAgentService.DEFAULT_FAST_MODEL : fast)
                .putString(PilotAgentService.KEY_STRONG_MODEL, strong.isEmpty() ? PilotAgentService.DEFAULT_STRONG_MODEL : strong)
                .putString(PilotAgentService.KEY_GENRE, GENRES[idx])
                .apply();
    }

    private void onStartEngineClicked() {
        saveConfig();
        if (!Settings.canDrawOverlays(this)) {
            Toast.makeText(this, "请先完成第 1 步：开启悬浮窗权限", Toast.LENGTH_SHORT).show();
            return;
        }
        if (!PilotAccessibilityService.isConnected()) {
            Toast.makeText(this, "请先完成第 2 步：开启无障碍极速触控", Toast.LENGTH_SHORT).show();
            return;
        }
        String key = apiKeyEt.getText().toString().trim();
        if (key.isEmpty()) {
            Toast.makeText(this, "请先在下方填入 API Key", Toast.LENGTH_SHORT).show();
            apiKeyEt.requestFocus();
            return;
        }
        MediaProjectionManager mpm = (MediaProjectionManager) getSystemService(Context.MEDIA_PROJECTION_SERVICE);
        startActivityForResult(mpm.createScreenCaptureIntent(), REQ_CAPTURE);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_CAPTURE) {
            if (resultCode == RESULT_OK && data != null) {
                Intent svc = new Intent(this, PilotAgentService.class);
                svc.setAction(PilotAgentService.ACTION_START);
                svc.putExtra(PilotAgentService.EXTRA_RESULT_CODE, resultCode);
                svc.putExtra(PilotAgentService.EXTRA_RESULT_DATA, data);
                if (Build.VERSION.SDK_INT >= 26) {
                    startForegroundService(svc);
                } else {
                    startService(svc);
                }
                Toast.makeText(this, "RadarPilot v6 悬浮球已启动，快去打开游戏吧！", Toast.LENGTH_SHORT).show();
                moveTaskToBack(true);
            } else {
                Toast.makeText(this, "需要允许「立即开始」实时屏幕捕获才能看图玩游戏", Toast.LENGTH_SHORT).show();
            }
        }
    }

    private int dp(int v) {
        return Math.round(v * dp);
    }

    private LinearLayout makeCard() {
        LinearLayout ll = new LinearLayout(this);
        ll.setOrientation(LinearLayout.VERTICAL);
        ll.setPadding(dp(14), dp(14), dp(14), dp(14));
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(Color.parseColor("#111C33"));
        bg.setCornerRadius(dp(14));
        bg.setStroke(dp(1), Color.parseColor("#1E3A5F"));
        ll.setBackground(bg);
        return ll;
    }

    private TextView sectionHeader(String txt) {
        TextView tv = new TextView(this);
        tv.setText(txt);
        tv.setTextColor(Color.parseColor("#E2E8F0"));
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f);
        tv.getPaint().setFakeBoldText(true);
        tv.setPadding(0, 0, 0, dp(8));
        return tv;
    }

    private TextView statusLine() {
        TextView tv = new TextView(this);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f);
        tv.setPadding(0, dp(6), 0, dp(4));
        return tv;
    }

    private TextView fieldLabel(String txt) {
        TextView tv = new TextView(this);
        tv.setText(txt);
        tv.setTextColor(Color.parseColor("#94A3B8"));
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        tv.setPadding(0, dp(8), 0, dp(4));
        return tv;
    }

    private EditText makeEditText(String initial, boolean isPassword) {
        EditText et = new EditText(this);
        et.setText(initial);
        et.setTextColor(Color.parseColor("#F8FAFC"));
        et.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f);
        et.setSingleLine(true);
        if (isPassword) {
            et.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        } else {
            et.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        }
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(Color.parseColor("#0F172A"));
        bg.setCornerRadius(dp(10));
        bg.setStroke(dp(1), Color.parseColor("#334155"));
        et.setBackground(bg);
        et.setPadding(dp(12), dp(10), dp(12), dp(10));
        return et;
    }

    private Button makeButton(String txt, String fillHex, String strokeHex) {
        Button b = new Button(this);
        b.setText(txt);
        b.setAllCaps(false);
        b.setTextColor(Color.WHITE);
        b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        b.setGravity(Gravity.CENTER);
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(Color.parseColor(fillHex));
        bg.setCornerRadius(dp(10));
        bg.setStroke(dp(1), Color.parseColor(strokeHex));
        b.setBackground(bg);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(6);
        b.setLayoutParams(lp);
        b.setPadding(dp(12), dp(10), dp(12), dp(10));
        return b;
    }
}
