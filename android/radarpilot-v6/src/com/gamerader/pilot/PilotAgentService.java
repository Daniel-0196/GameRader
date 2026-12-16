package com.gamerader.pilot;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.graphics.drawable.GradientDrawable;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.Looper;
import android.provider.Settings;
import android.util.DisplayMetrics;
import android.util.Log;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowManager;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.LinkedList;
import java.util.List;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Pattern;

/**
 * RadarPilot v6.1 On-Device Autonomous Agent Foreground Service:
 * - Native MediaProjection VirtualDisplay + ImageReader (<10ms zero-ADB capture)
 * - Fullscreen click-through SkyDive danmaku + 60fps GameLab blue touch circle & comet trail
 * - Draggable right-edge Start/Pause floating pill (manual play)
 * - Remote ECS 7x24 Scheduler Control via `com.gamerader.pilot.CONTROL` broadcast + atomic
 *   `session.json` / `before.png` / `after.png` / `event.png` telemetry handoff in app external files dir.
 */
public final class PilotAgentService extends Service {
    public static final String VERSION = "v6.4.0-native";
    public static final String PREFS = "radarpilot_v6";
    public static final String KEY_PROVIDER = "provider_idx";
    public static final String KEY_ENDPOINT = "endpoint";
    public static final String KEY_API_KEY = "api_key";
    public static final String KEY_FAST_MODEL = "fast_model";
    public static final String KEY_STRONG_MODEL = "strong_model";
    public static final String KEY_GENRE = "default_genre";
    public static final String KEY_LIFETIME_COST_MICROS = "lifetime_cost_usd_micros";
    public static final String KEY_LIFETIME_IN_TOK = "lifetime_in_tok";
    public static final String KEY_LIFETIME_CACHED_TOK = "lifetime_cached_tok";
    public static final String KEY_LIFETIME_OUT_TOK = "lifetime_out_tok";
    public static final String KEY_LIFETIME_VLM_CALLS = "lifetime_vlm_calls";
    public static final String KEY_LIFETIME_LOCKED_UNLOCKED = "lifetime_locked_unlocked";
    public static final String KEY_LIFETIME_ORDERS = "lifetime_orders";

    public static final String DEFAULT_ENDPOINT = "https://api.openai.com/v1/responses";
    public static final String DEFAULT_FAST_MODEL = "gpt-6.1-terra";
    public static final String DEFAULT_STRONG_MODEL = "gpt-6.1-terra";
    public static final String DEFAULT_GENRE = "merge2";

    public static final String ACTION_START = "com.gamerader.pilot.START";
    public static final String ACTION_STOP = "com.gamerader.pilot.STOP";
    public static final String ACTION_CONTROL = "com.gamerader.pilot.CONTROL";
    public static final String ACTION_HOT_RELOAD = "com.gamerader.pilot.HOT_RELOAD";
    public static final String EXTRA_RESULT_CODE = "result_code";
    public static final String EXTRA_RESULT_DATA = "result_data";

    private static final String CHANNEL_ID = "radarpilot_v6_channel";
    private static final int NOTIF_ID = 6001;

    private static final Pattern META_RE = Pattern.compile(
            "(?i)\\b(build|landmark|renovat|castle|order|serve|heist|shutdown|album|sticker|wheel|claim|collect|reward|quest|task|upgrade|area|chest)\\b"
                    + "|订单|装修|地标|拆家|抢劫|领奖|活动|任务|建造|交付|提交");
    private static final Pattern DICE_RE = Pattern.compile("(?i)\\b(go|roll|dice|multiplier)\\b|掷骰|骰子");
    private static final Pattern BOOSTER_RE = Pattern.compile("(?i)\\b(booster|bomb|rocket|propeller|ball)\\b|道具|炸弹|火箭");

    private static volatile boolean serviceRunning = false;
    private static volatile boolean agentActive = false;

    public static boolean isServiceRunning() {
        return serviceRunning;
    }

    public static boolean isAgentActive() {
        return agentActive;
    }

    private WindowManager wm;
    private PilotOverlayView overlay;
    private TextView pillView;
    private WindowManager.LayoutParams pillParams;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private MediaProjection mediaProjection;
    private VirtualDisplay virtualDisplay;
    private ImageReader imageReader;
    private HandlerThread captureThread;
    private Handler captureHandler;

    private final Object frameLock = new Object();
    private Bitmap latestBitmap;
    private volatile long lastImageMs = 0L;
    private volatile boolean loggedFirstFrame = false;
    private volatile boolean forceNextFrame = false;

    private volatile PilotVlmClient.HotConfig hotConfig = new PilotVlmClient.HotConfig();
    private volatile long hotConfigMtime = 0L;
    private volatile String lastHotConfigRaw = "";
    private volatile long lifetimeCostMicros = 0L; // 1 USD = 1_000_000 micros
    private volatile long lifetimeInTok = 0L;
    private volatile long lifetimeCachedTok = 0L;
    private volatile long lifetimeOutTok = 0L;
    private volatile long lifetimeVlmCalls = 0L;
    private volatile long lifetimeLockedUnlocked = 0L;
    private volatile long lifetimeOrders = 0L;

    private int screenW = 720;
    private int screenH = 1280;
    private int capW = 432;
    private int capH = 768;

    private final AtomicBoolean destroyed = new AtomicBoolean(false);
    private volatile int loopGen = 0;
    private Thread loopThread;
    private volatile int confirmedSteps = 0;

    // Managed session state (populated when orchestrated by HK ECS via com.gamerader.pilot.CONTROL)
    private static final class SessionState {
        String sessionId = "";
        boolean managed = false;
        String state = "idle"; // idle | running | completed | paused
        String gameId = "";
        String gameName = "";
        String genre = DEFAULT_GENRE;
        String model = "";
        long startedAt = 0L;
        int maxSteps = 0;
        long deadlineMs = 0L;
        int stepsExecuted = 0;
        int actionsSent = 0;
        int actionsConfirmed = 0;
        int coreConfirmed = 0;
        int metaConfirmed = 0;
        int vlmCalls = 0;
        int tier0Hits = 0;
        int tier1Hits = 0;
        int lockedUnlocked = 0;
        int ordersSubmitted = 0;
        long inputTokens = 0L;
        long cachedTokens = 0L;
        long outputTokens = 0L;
        long sessionCostMicros = 0L;
        long vlmMsSum = 0L;
        String stopReason = "";
        String lastScene = "board";
        String progress = "";
        String managerHint = "";
        final Set<String> activities = new LinkedHashSet<>();
        boolean hasPairShots = false;
        boolean hasEventShot = false;
        int[] lastPairCoords = null; // [x1,y1,x2,y2] or [px,py,-1,-1]
        String lastPairAction = "";
        final List<JSONObject> stepLogs = new ArrayList<>();
    }

    private final Object sessionLock = new Object();
    private SessionState session = new SessionState();
    private volatile boolean resetLoopRequested = false;
    private boolean receiverRegistered = false;

    private final BroadcastReceiver controlReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (intent == null) return;
            if (ACTION_HOT_RELOAD.equals(intent.getAction())) {
                reloadHotConfig(true);
                return;
            }
            if (!ACTION_CONTROL.equals(intent.getAction())) return;
            String cmd = intent.getStringExtra("cmd");
            if (cmd == null) return;
            if ("reload".equals(cmd)) {
                reloadHotConfig(true);
                return;
            }
            if ("reset_quota".equals(cmd)) {
                resetLifetimeQuota();
                return;
            }
            if ("start".equals(cmd)) {
                if (!PilotAccessibilityService.isConnected()) {
                    writeIdleError("accessibility_not_connected");
                    return;
                }
                String key = getSharedPreferences(PREFS, MODE_PRIVATE).getString(KEY_API_KEY, "").trim();
                if (key.isEmpty()) {
                    writeIdleError("api_key_not_configured");
                    return;
                }
                String sid = intent.getStringExtra("session_id");
                if (sid == null || sid.trim().isEmpty()) sid = "ecs-" + System.currentTimeMillis();
                String gid = intent.getStringExtra("game");
                String gname = intent.getStringExtra("game_name");
                String genre = intent.getStringExtra("genre");
                String hint = intent.getStringExtra("hint");
                int maxSteps = Math.max(1, Math.min(40, intent.getIntExtra("max_steps", 12)));
                int budgetSec = Math.max(20, Math.min(600, intent.getIntExtra("budget_sec", 80)));

                synchronized (sessionLock) {
                    SessionState s = new SessionState();
                    s.sessionId = sid.trim();
                    s.managed = true;
                    s.state = "running";
                    s.gameId = gid == null ? "" : gid.trim();
                    s.gameName = (gname == null || gname.trim().isEmpty()) ? s.gameId : gname.trim();
                    s.genre = (genre == null || genre.trim().isEmpty()) ? DEFAULT_GENRE : genre.trim();
                    s.managerHint = hint == null ? "" : hint.trim();
                    s.startedAt = System.currentTimeMillis();
                    s.maxSteps = maxSteps;
                    s.deadlineMs = s.startedAt + budgetSec * 1000L;
                    session = s;
                }
                clearShotFiles();
                resetLoopRequested = true;
                agentActive = true;
                flushSessionJson();
                updatePillVisual();
                postDanmaku("中控调度", "开始 " + (gname != null ? gname : gid) + " (" + maxSteps + "步)", true);
            } else if ("pause".equals(cmd)) {
                agentActive = false;
                synchronized (sessionLock) {
                    if ("running".equals(session.state)) {
                        session.state = "completed";
                        session.stopReason = "paused_by_ecs";
                    }
                }
                flushSessionJson();
                updatePillVisual();
                postDanmaku("中控调度", "本轮调度结束，等待切下一个游戏", false);
            } else if ("status".equals(cmd)) {
                flushSessionJson();
            }
        }
    };

    private void writeIdleError(String reason) {
        synchronized (sessionLock) {
            session.state = "completed";
            session.stopReason = reason;
        }
        flushSessionJson();
        postDanmaku("中控异常", reason, false);
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if (intent == null || !intent.hasExtra(EXTRA_RESULT_DATA)) {
            stopSelf();
            return START_NOT_STICKY;
        }

        int resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, 0);
        Intent resultData = intent.getParcelableExtra(EXTRA_RESULT_DATA);
        if (resultData == null) {
            stopSelf();
            return START_NOT_STICKY;
        }

        startForegroundCompat();
        loadLifetimeQuota();
        reloadHotConfig(false);
        cleanupCaptureAndUi();
        registerControlReceiver();

        wm = (WindowManager) getSystemService(WINDOW_SERVICE);
        DisplayMetrics dm = new DisplayMetrics();
        wm.getDefaultDisplay().getRealMetrics(dm);
        screenW = Math.max(360, dm.widthPixels);
        screenH = Math.max(640, dm.heightPixels);

        float scale = Math.min(1f, 360f / (float) screenW);
        capW = Math.max(240, (Math.round(screenW * scale) / 2) * 2);
        capH = Math.max(360, (Math.round(screenH * scale) / 2) * 2);
        int capDpi = Math.max(120, Math.round(dm.densityDpi * scale));

        MediaProjectionManager mpm = (MediaProjectionManager) getSystemService(Context.MEDIA_PROJECTION_SERVICE);
        mediaProjection = mpm.getMediaProjection(resultCode, resultData);
        if (mediaProjection == null) {
            stopSelf();
            return START_NOT_STICKY;
        }

        captureThread = new HandlerThread("PilotCapture");
        captureThread.start();
        captureHandler = new Handler(captureThread.getLooper());

        mediaProjection.registerCallback(new MediaProjection.Callback() {
            @Override
            public void onStop() {
                mainHandler.post(() -> {
                    if (overlay != null) {
                        overlay.postDanmaku("Pilot", "录屏授权已结束，引擎停止", false);
                    }
                    stopSelf();
                });
            }
        }, captureHandler);

        imageReader = ImageReader.newInstance(capW, capH, PixelFormat.RGBA_8888, 2);
        imageReader.setOnImageAvailableListener(this::onImageAvailable, captureHandler);
        virtualDisplay = mediaProjection.createVirtualDisplay(
                "RadarPilotV6",
                capW,
                capH,
                capDpi,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                imageReader.getSurface(),
                null,
                captureHandler);

        attachOverlays();
        serviceRunning = true;
        agentActive = false;
        destroyed.set(false);
        flushSessionJson();
        startLoopThread();

        if (overlay != null) {
            overlay.postDanmaku("v6.1", "已就绪 · 支持手动点「▶ 开跑」与香港中控7×24轮换", true);
        }
        return START_NOT_STICKY;
    }

    private void registerControlReceiver() {
        if (receiverRegistered) return;
        IntentFilter f = new IntentFilter();
        f.addAction(ACTION_CONTROL);
        f.addAction(ACTION_HOT_RELOAD);
        if (Build.VERSION.SDK_INT >= 33) {
            registerReceiver(controlReceiver, f, Context.RECEIVER_EXPORTED);
        } else {
            registerReceiver(controlReceiver, f);
        }
        receiverRegistered = true;
    }

    private void loadLifetimeQuota() {
        SharedPreferences sp = getSharedPreferences(PREFS, MODE_PRIVATE);
        lifetimeCostMicros = sp.getLong(KEY_LIFETIME_COST_MICROS, 0L);
        lifetimeInTok = sp.getLong(KEY_LIFETIME_IN_TOK, 0L);
        lifetimeCachedTok = sp.getLong(KEY_LIFETIME_CACHED_TOK, 0L);
        lifetimeOutTok = sp.getLong(KEY_LIFETIME_OUT_TOK, 0L);
        lifetimeVlmCalls = sp.getLong(KEY_LIFETIME_VLM_CALLS, 0L);
        lifetimeLockedUnlocked = sp.getLong(KEY_LIFETIME_LOCKED_UNLOCKED, 0L);
        lifetimeOrders = sp.getLong(KEY_LIFETIME_ORDERS, 0L);
    }

    private void resetLifetimeQuota() {
        lifetimeCostMicros = 0L;
        lifetimeInTok = 0L;
        lifetimeCachedTok = 0L;
        lifetimeOutTok = 0L;
        lifetimeVlmCalls = 0L;
        lifetimeLockedUnlocked = 0L;
        lifetimeOrders = 0L;
        getSharedPreferences(PREFS, MODE_PRIVATE).edit()
                .putLong(KEY_LIFETIME_COST_MICROS, 0L)
                .putLong(KEY_LIFETIME_IN_TOK, 0L)
                .putLong(KEY_LIFETIME_CACHED_TOK, 0L)
                .putLong(KEY_LIFETIME_OUT_TOK, 0L)
                .putLong(KEY_LIFETIME_VLM_CALLS, 0L)
                .putLong(KEY_LIFETIME_LOCKED_UNLOCKED, 0L)
                .putLong(KEY_LIFETIME_ORDERS, 0L)
                .apply();
        flushSessionJson();
        updatePillVisual();
        postDanmaku("额度归零", "本地消费计数已重置", true);
    }

    private void addVlmUsage(int inTok, int cachedTok, int outTok, double costUsd) {
        long costMicros = Math.round(costUsd * 1_000_000.0);
        synchronized (sessionLock) {
            session.inputTokens += inTok;
            session.cachedTokens += cachedTok;
            session.outputTokens += outTok;
            session.sessionCostMicros += costMicros;
        }
        lifetimeCostMicros += costMicros;
        lifetimeInTok += inTok;
        lifetimeCachedTok += cachedTok;
        lifetimeOutTok += outTok;
        lifetimeVlmCalls++;
        getSharedPreferences(PREFS, MODE_PRIVATE).edit()
                .putLong(KEY_LIFETIME_COST_MICROS, lifetimeCostMicros)
                .putLong(KEY_LIFETIME_IN_TOK, lifetimeInTok)
                .putLong(KEY_LIFETIME_CACHED_TOK, lifetimeCachedTok)
                .putLong(KEY_LIFETIME_OUT_TOK, lifetimeOutTok)
                .putLong(KEY_LIFETIME_VLM_CALLS, lifetimeVlmCalls)
                .apply();
        updatePillVisual();
    }

    private void reloadHotConfig(boolean notify) {
        File dir = getExternalFilesDir(null);
        if (dir == null) return;
        File f = new File(dir, "hot_config.json");
        if (!f.exists() || !f.isFile()) return;
        long mt = f.lastModified();
        if (!notify && mt == hotConfigMtime) return;
        try (FileInputStream fis = new FileInputStream(f)) {
            byte[] buf = new byte[(int) Math.min(65536, f.length())];
            int n = fis.read(buf);
            if (n > 0) {
                String raw = new String(buf, 0, n, StandardCharsets.UTF_8);
                if (raw.equals(lastHotConfigRaw)) {
                    hotConfigMtime = mt;
                    return; // Deduplicate identical hot-reload pushes!
                }
                lastHotConfigRaw = raw;
                PilotVlmClient.HotConfig next = PilotVlmClient.HotConfig.fromJson(raw);
                hotConfig = next;
                hotConfigMtime = mt;
                Log.i("RadarPilotV6", "HotConfig reloaded: version=" + next.version
                        + " effort=" + next.effort + " detail=" + next.detail
                        + " lockedNcc=" + next.lockedUpperNccMin);
                flushSessionJson();
                if (notify) {
                    postDanmaku("热更新", "配置 " + next.version + " 秒生效 (" + next.effort + "/" + next.detail + ")", true);
                }
            }
        } catch (Throwable t) {
            Log.w("RadarPilotV6", "HotConfig reload error: " + t.getMessage());
        }
    }

    private void startForegroundCompat() {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "RadarPilot v6 自主玩游戏引擎", NotificationManager.IMPORTANCE_LOW);
            ch.setShowBadge(false);
            nm.createNotificationChannel(ch);
        }
        PendingIntent pi = PendingIntent.getActivity(
                this, 0, new Intent(this, MainActivity.class),
                Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0);
        Notification.Builder nb = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);
        Notification notif = nb
                .setContentTitle("RadarPilot v6.1 引擎运行中")
                .setContentText("端侧实时看图 + 无障碍触控 + 中控调度待命")
                .setSmallIcon(android.R.drawable.ic_media_play)
                .setContentIntent(pi)
                .setOngoing(true)
                .build();

        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
        } else {
            startForeground(NOTIF_ID, notif);
        }
    }

    private void onImageAvailable(ImageReader reader) {
        Image img = null;
        try {
            img = reader.acquireLatestImage();
            if (img == null) return;
            long now = System.currentTimeMillis();
            if (loggedFirstFrame && !forceNextFrame && now - lastImageMs < 140L) {
                return; // Throttle idle captures (~7fps) while staying instant when forceNextFrame is set!
            }
            forceNextFrame = false;
            lastImageMs = now;
            Image.Plane[] planes = img.getPlanes();
            if (planes == null || planes.length == 0) return;
            ByteBuffer buf = planes[0].getBuffer();
            int pixelStride = planes[0].getPixelStride();
            int rowStride = planes[0].getRowStride();
            int rowPadding = rowStride - pixelStride * capW;
            int paddedW = capW + (pixelStride > 0 ? rowPadding / pixelStride : 0);

            Bitmap raw = Bitmap.createBitmap(paddedW, capH, Bitmap.Config.ARGB_8888);
            raw.copyPixelsFromBuffer(buf);
            Bitmap clean;
            if (paddedW != capW) {
                clean = Bitmap.createBitmap(raw, 0, 0, capW, capH);
                raw.recycle();
            } else {
                clean = raw;
            }
            synchronized (frameLock) {
                if (latestBitmap != null && !latestBitmap.isRecycled()) {
                    latestBitmap.recycle();
                }
                latestBitmap = clean;
            }
            if (!loggedFirstFrame) {
                loggedFirstFrame = true;
                Log.i("RadarPilotV6", "First MediaProjection frame captured: " + capW + "x" + capH);
            }
        } catch (Throwable t) {
            Log.w("RadarPilotV6", "onImageAvailable error: " + t.getMessage());
        } finally {
            if (img != null) {
                try { img.close(); } catch (Throwable ignored) {}
            }
        }
    }

    private Bitmap snapshotBitmap() {
        long deadline = System.currentTimeMillis() + 1500L;
        while (!destroyed.get()) {
            synchronized (frameLock) {
                if (latestBitmap != null && !latestBitmap.isRecycled()) {
                    return latestBitmap.copy(Bitmap.Config.ARGB_8888, false);
                }
            }
            if (System.currentTimeMillis() >= deadline) return null;
            sleepQuiet(40);
        }
        return null;
    }

    private void attachOverlays() {
        if (!Settings.canDrawOverlays(this)) return;
        int overlayType = Build.VERSION.SDK_INT >= 26
                ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                : WindowManager.LayoutParams.TYPE_PHONE;

        overlay = new PilotOverlayView(this);
        WindowManager.LayoutParams fullLp = new WindowManager.LayoutParams(
                WindowManager.LayoutParams.MATCH_PARENT,
                WindowManager.LayoutParams.MATCH_PARENT,
                overlayType,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                        | WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
                        | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN
                        | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
                PixelFormat.TRANSLUCENT);
        fullLp.gravity = Gravity.TOP | Gravity.START;
        wm.addView(overlay, fullLp);

        float dp = getResources().getDisplayMetrics().density;
        pillView = new TextView(this);
        pillView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        pillView.setTextColor(Color.WHITE);
        pillView.setGravity(Gravity.CENTER);
        pillView.setPadding((int) (12 * dp), (int) (7 * dp), (int) (12 * dp), (int) (7 * dp));
        updatePillVisual();

        pillParams = new WindowManager.LayoutParams(
                WindowManager.LayoutParams.WRAP_CONTENT,
                WindowManager.LayoutParams.WRAP_CONTENT,
                overlayType,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
                PixelFormat.TRANSLUCENT);
        pillParams.gravity = Gravity.TOP | Gravity.END;
        pillParams.x = (int) (8 * dp);
        pillParams.y = (int) (screenH * 0.44f);

        pillView.setOnTouchListener(new View.OnTouchListener() {
            float downRawX, downRawY;
            int startX, startY;
            long downMs;
            boolean moved;

            @Override
            public boolean onTouch(View v, MotionEvent e) {
                switch (e.getActionMasked()) {
                    case MotionEvent.ACTION_DOWN:
                        downRawX = e.getRawX();
                        downRawY = e.getRawY();
                        startX = pillParams.x;
                        startY = pillParams.y;
                        downMs = System.currentTimeMillis();
                        moved = false;
                        return true;
                    case MotionEvent.ACTION_MOVE:
                        float dx = e.getRawX() - downRawX;
                        float dy = e.getRawY() - downRawY;
                        if (Math.hypot(dx, dy) > 10f * dp) moved = true;
                        if (moved) {
                            pillParams.x = Math.max(0, Math.min(screenW - v.getWidth(), Math.round(startX - dx)));
                            pillParams.y = Math.max((int) (48 * dp), Math.min(screenH - (int) (100 * dp), Math.round(startY + dy)));
                            try { wm.updateViewLayout(pillView, pillParams); } catch (Throwable ignored) {}
                        }
                        return true;
                    case MotionEvent.ACTION_UP:
                        long held = System.currentTimeMillis() - downMs;
                        if (!moved) {
                            if (held >= 680L) {
                                Intent cfg = new Intent(PilotAgentService.this, MainActivity.class);
                                cfg.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                                startActivity(cfg);
                            } else {
                                toggleAgentManual();
                            }
                        }
                        return true;
                    default:
                        return false;
                }
            }
        });
        wm.addView(pillView, pillParams);
    }

    private void toggleAgentManual() {
        if (!agentActive) {
            if (!PilotAccessibilityService.isConnected()) {
                postDanmaku("提示", "请先开启「RadarPilot 极速触控引擎」无障碍", false);
                return;
            }
            String key = getSharedPreferences(PREFS, MODE_PRIVATE).getString(KEY_API_KEY, "").trim();
            if (key.isEmpty()) {
                postDanmaku("提示", "请先长按悬浮球返回配置填入个人 API Key", false);
                return;
            }
            synchronized (sessionLock) {
                SessionState s = new SessionState();
                s.sessionId = "manual-" + System.currentTimeMillis();
                s.managed = false;
                s.state = "running";
                s.startedAt = System.currentTimeMillis();
                session = s;
            }
            resetLoopRequested = true;
            agentActive = true;
            flushSessionJson();
            postDanmaku("v6.1", "手动接管启动！实时看图 + 极速操控中", true);
        } else {
            agentActive = false;
            synchronized (sessionLock) {
                session.state = "paused";
                session.stopReason = "manual_pause";
            }
            flushSessionJson();
            postDanmaku("暂停", "已暂停操作 · 点悬浮球随时恢复", false);
        }
        updatePillVisual();
    }

    private void updatePillVisual() {
        mainHandler.post(() -> {
            if (pillView == null) return;
            float dp = getResources().getDisplayMetrics().density;
            GradientDrawable bg = new GradientDrawable();
            bg.setCornerRadius(20f * dp);
            if (agentActive) {
                bg.setColor(Color.argb(228, 14, 116, 200));
                bg.setStroke((int) (1.3f * dp), Color.parseColor("#7DD3FC"));
                double spent = lifetimeCostMicros / 1_000_000.0;
                pillView.setText(String.format(Locale.US, "⏸ %d · $%.3f", confirmedSteps, spent));
            } else {
                bg.setColor(Color.argb(215, 15, 23, 42));
                bg.setStroke((int) (1.3f * dp), Color.parseColor("#38BDF8"));
                pillView.setText("▶ 开跑");
            }
            pillView.setBackground(bg);
        });
    }

    private void startLoopThread() {
        final int myGen = ++loopGen;
        if (loopThread != null) {
            loopThread.interrupt();
        }
        loopThread = new Thread(() -> runAutonomousLoop(myGen), "RadarPilotV6Loop-" + myGen);
        loopThread.start();
    }

    private static final class GameProfile {
        final String id;
        final String name;
        final String genre;
        final boolean isSystemOrSelf;

        GameProfile(String id, String name, String genre, boolean isSystemOrSelf) {
            this.id = id;
            this.name = name;
            this.genre = genre;
            this.isSystemOrSelf = isSystemOrSelf;
        }
    }

    private GameProfile resolveForegroundGame(String pkg, String fallbackGenre) {
        synchronized (sessionLock) {
            if (session.managed && !session.gameId.isEmpty()) {
                return new GameProfile(session.gameId, session.gameName, session.genre, false);
            }
        }
        if (MainActivity.isVisible()) {
            return new GameProfile("self", "配置页", fallbackGenre, true);
        }
        if (pkg == null) pkg = "";
        String lower = pkg.toLowerCase();
        if (lower.equals("com.android.settings")
                || lower.equals("com.android.packageinstaller")
                || lower.equals("com.google.android.packageinstaller")
                || lower.equals("com.android.permissioncontroller")) {
            return new GameProfile("system", "系统设置", fallbackGenre, true);
        }
        if (lower.contains("fatmerge")) return new GameProfile("tasty", "Tasty Travels", "merge2", false);
        if (lower.contains("foodstars")) return new GameProfile("foodstars", "Foodstars", "merge2", false);
        if (lower.contains("flambe")) return new GameProfile("flambe", "Flambé", "merge2", false);
        if (lower.contains("merge.foodie") || lower.contains("yumtopia")) return new GameProfile("yumtopia", "Yumtopia", "merge2", false);
        if (lower.contains("royalmatch")) return new GameProfile("royalmatch", "Royal Match", "match3", false);
        if (lower.contains("monopolygo")) return new GameProfile("monopolygo", "Monopoly GO!", "board_dice", false);
        if (lower.isEmpty() || "com.gamerader.pilot".equals(lower) || lower.contains("launcher") || lower.contains("upslide")) {
            // Unity/Cocos full-screen games on vivo/Android 16 often omit window-state events when resumed from recents/launcher.
            return new GameProfile("active_game", "当前游戏", fallbackGenre, false);
        }

        int dot = pkg.lastIndexOf('.');
        String shortName = (dot >= 0 && dot + 1 < pkg.length()) ? pkg.substring(dot + 1) : pkg;
        return new GameProfile(shortName.toLowerCase(), shortName, fallbackGenre, false);
    }

    private void finishManagedSession(String reason) {
        synchronized (sessionLock) {
            if (!session.managed) return;
            session.state = "completed";
            session.stopReason = reason;
        }
        agentActive = false;
        flushSessionJson();
        updatePillVisual();
        postDanmaku("本轮完成", reason + " · 等待中控切换下一款", true);
    }

    private boolean isManagedBudgetExceeded() {
        synchronized (sessionLock) {
            if (!session.managed) return false;
            if (session.maxSteps > 0 && session.stepsExecuted >= session.maxSteps) {
                finishManagedSession("max_steps");
                return true;
            }
            if (session.deadlineMs > 0 && System.currentTimeMillis() >= session.deadlineMs) {
                finishManagedSession("time_budget");
                return true;
            }
            return false;
        }
    }

    private void recordStepTelemetry(
            String tier,
            String genre,
            String scene,
            String action,
            int[] coords,
            boolean verified,
            String thought,
            long vlmMs,
            String modelUsed,
            String progress,
            String activity,
            Bitmap beforeBmp,
            Bitmap afterBmp
    ) {
        boolean isCore = false;
        boolean isMeta = false;
        if (verified) {
            if ("merge2".equals(genre) && "drag".equals(action)) {
                isCore = true;
            } else if ("match3".equals(genre) && ("board".equals(scene) || "tutorial".equals(scene))
                    && ("drag".equals(action) || BOOSTER_RE.matcher(thought).find())) {
                isCore = true;
            } else if ("board_dice".equals(genre) && ("board".equals(scene) || "tutorial".equals(scene))
                    && "tap".equals(action) && DICE_RE.matcher(thought).find()) {
                isCore = true;
            } else if ("meta".equals(scene) || "minigame".equals(scene) || "event".equals(scene)
                    || META_RE.matcher(thought).find()) {
                isMeta = true;
            }
        }

        if (verified && beforeBmp != null && afterBmp != null) {
            savePngFile("before.png", beforeBmp);
            savePngFile("after.png", afterBmp);
        }
        if (activity != null && !activity.isEmpty() && beforeBmp != null) {
            savePngFile("event.png", beforeBmp);
        }

        synchronized (sessionLock) {
            session.stepsExecuted++;
            if (!"wait".equals(action) && !"hold".equals(action)) session.actionsSent++;
            if ("tier0".equals(tier)) session.tier0Hits++;
            else if ("tier1".equals(tier)) session.tier1Hits++;
            else if ("vlm".equals(tier)) session.vlmCalls++;
            if (modelUsed != null && !modelUsed.isEmpty()) session.model = modelUsed;
            if (scene != null && !scene.isEmpty()) session.lastScene = scene;
            if (progress != null && !progress.isEmpty()) session.progress = progress;
            if (activity != null && !activity.isEmpty()) {
                session.activities.add(activity);
                session.hasEventShot = true;
            }
            if (verified) {
                session.actionsConfirmed++;
                if (isCore) session.coreConfirmed++;
                else if (isMeta) session.metaConfirmed++;
                if (beforeBmp != null && afterBmp != null) {
                    session.hasPairShots = true;
                    session.lastPairCoords = coords;
                    session.lastPairAction = action;
                }
            }
            try {
                JSONObject log = new JSONObject();
                log.put("step", session.stepsExecuted);
                log.put("tier", tier);
                log.put("scene", scene);
                log.put("action", action);
                log.put("verified", verified);
                log.put("thought", thought == null ? "" : thought);
                log.put("vlmMs", vlmMs);
                if (coords != null && coords.length >= 2) {
                    JSONArray ca = new JSONArray();
                    for (int v : coords) ca.put(v);
                    log.put("coords", ca);
                }
                session.stepLogs.add(log);
                while (session.stepLogs.size() > 16) session.stepLogs.remove(0);
            } catch (Throwable ignored) {}
        }
        flushSessionJson();
    }

    private void runAutonomousLoop(int myGen) {
        String lastGameKey = "";
        PilotVisionCore.Grid learnedGrid = null;
        int[] learnedGenerator = null;
        int genBurstSinceVlm = 0;
        String lastScene = "board";
        int consecutiveFails = 0;
        int blankStreak = 0;
        int safetyHoldStreak = 0;
        int stepsSinceVlm = 0;
        String feedback = null;
        String prevMarkedB64 = null;
        LinkedList<String> recentHistory = new LinkedList<>();
        Set<String> excludedPairs = new HashSet<>();
        long lastWaitingNoticeMs = 0L;

        while (!destroyed.get() && loopGen == myGen) {
            if (!agentActive) {
                sleepQuiet(180);
                continue;
            }
            if (isManagedBudgetExceeded()) {
                sleepQuiet(180);
                continue;
            }
            if (resetLoopRequested) {
                resetLoopRequested = false;
                learnedGrid = null;
                learnedGenerator = null;
                genBurstSinceVlm = 0;
                lastScene = "board";
                consecutiveFails = 0;
                blankStreak = 0;
                safetyHoldStreak = 0;
                stepsSinceVlm = 0;
                feedback = null;
                prevMarkedB64 = null;
                recentHistory.clear();
                excludedPairs.clear();
            }
            if (!PilotAccessibilityService.isConnected()) {
                postDanmaku("警告", "无障碍服务已断开，自动暂停", false);
                finishManagedSession("accessibility_disconnected");
                agentActive = false;
                updatePillVisual();
                sleepQuiet(500);
                continue;
            }

            SharedPreferences sp = getSharedPreferences(PREFS, MODE_PRIVATE);
            reloadHotConfig(false);
            PilotVlmClient.HotConfig cfg = hotConfig;
            String endpoint = sp.getString(KEY_ENDPOINT, DEFAULT_ENDPOINT).trim();
            String apiKey = sp.getString(KEY_API_KEY, "").trim();
            String fastModel = !cfg.fastModel.isEmpty() ? cfg.fastModel : sp.getString(KEY_FAST_MODEL, DEFAULT_FAST_MODEL).trim();
            String strongModel = !cfg.strongModel.isEmpty() ? cfg.strongModel : sp.getString(KEY_STRONG_MODEL, DEFAULT_STRONG_MODEL).trim();
            String defaultGenre = sp.getString(KEY_GENRE, DEFAULT_GENRE).trim();
            if (endpoint.isEmpty()) endpoint = DEFAULT_ENDPOINT;
            if (fastModel.isEmpty()) fastModel = DEFAULT_FAST_MODEL;
            if (strongModel.isEmpty()) strongModel = DEFAULT_STRONG_MODEL;
            if ((lifetimeCostMicros / 1_000_000.0) >= cfg.dailyLimitUsd) {
                postDanmaku("额度保护", String.format(Locale.US, "已达设定上限 $%.2f，自动暂停", cfg.dailyLimitUsd), false);
                agentActive = false;
                updatePillVisual();
                sleepQuiet(1500);
                continue;
            }
            if (apiKey.isEmpty()) {
                postDanmaku("提示", "未配置个人 API Key，已暂停", false);
                finishManagedSession("api_key_missing");
                agentActive = false;
                updatePillVisual();
                sleepQuiet(500);
                continue;
            }

            String curPkg = PilotAccessibilityService.getCurrentPackage();
            GameProfile game = resolveForegroundGame(curPkg, defaultGenre);
            if (game.isSystemOrSelf) {
                long now = System.currentTimeMillis();
                if (now - lastWaitingNoticeMs > 5500L) {
                    postDanmaku("待机", "等待切入游戏画面…", true);
                    lastWaitingNoticeMs = now;
                }
                sleepQuiet(650);
                continue;
            }

            String gameKey = game.id + ":" + game.genre;
            if (!gameKey.equals(lastGameKey)) {
                lastGameKey = gameKey;
                learnedGrid = null;
                learnedGenerator = null;
                genBurstSinceVlm = 0;
                lastScene = "board";
                consecutiveFails = 0;
                blankStreak = 0;
                safetyHoldStreak = 0;
                stepsSinceVlm = 0;
                feedback = null;
                prevMarkedB64 = null;
                recentHistory.clear();
                excludedPairs.clear();
                synchronized (sessionLock) {
                    if (!session.managed) {
                        session.gameId = game.id;
                        session.gameName = game.name;
                        session.genre = game.genre;
                    }
                }
                postDanmaku(game.name, "识别游戏 [" + game.genre + "]，开始自主推进", true);
            }

            Bitmap beforeBmp = snapshotBitmap();
            if (beforeBmp == null) {
                Log.w("RadarPilotV6", "snapshotBitmap returned null (waiting for MediaProjection frame)");
                postDanmaku("看图等待", "等待屏幕帧输入…（可轻滑一下画面唤醒）", false);
                sleepQuiet(700);
                continue;
            }

            PilotVisionCore.Frame beforeFrame;
            try {
                beforeFrame = PilotVisionCore.fromBitmap(beforeBmp);
            } catch (Throwable t) {
                beforeBmp.recycle();
                sleepQuiet(300);
                continue;
            }

            // 1. Zero-VLM Blank Screen Guard
            if (beforeFrame.isBlank) {
                beforeBmp.recycle();
                blankStreak++;
                postDanmaku(game.name, "画面黑屏/加载中，0元等待渲染… (" + blankStreak + "/4)", true);
                if (blankStreak >= 4) {
                    finishManagedSession("app_blank_or_not_ready");
                }
                sleepQuiet(1800);
                continue;
            }
            blankStreak = 0;

            // 1b. TOP PRIORITY STEP 0 (0ms VLM!): Detect bright green "完成/Serve" order button & submit BEFORE merging!
            if ("merge2".equals(game.genre) && ("board".equals(lastScene) || "tutorial".equals(lastScene))) {
                int[] readyOrder = PilotVisionCore.findReadyOrderButton(beforeFrame);
                if (readyOrder != null) {
                    String oThought = "发现绿色完成按钮，极速交单！";
                    postDanmaku("0元交单", oThought, true);
                    if (execTap(readyOrder[0], readyOrder[1])) {
                        forceNextFrame = true;
                        sleepQuiet(cfg.tapSettleMs + 90);
                        Bitmap oa = snapshotBitmap();
                        if (oa != null) {
                            PilotVisionCore.Frame oaf = PilotVisionCore.fromBitmap(oa);
                            boolean oOk = PilotVisionCore.verifyTap(beforeFrame, oaf, readyOrder[0], readyOrder[1]);
                            recordStepTelemetry("tier0", game.genre, "meta", "tap",
                                    new int[]{readyOrder[0], readyOrder[1], -1, -1}, oOk, oThought, 0L, null, null, null, beforeBmp, oa);
                            oa.recycle();
                            if (oOk) {
                                beforeBmp.recycle();
                                confirmedSteps++;
                                synchronized (sessionLock) { session.ordersSubmitted++; }
                                lifetimeOrders++;
                                getSharedPreferences(PREFS, MODE_PRIVATE).edit().putLong(KEY_LIFETIME_ORDERS, lifetimeOrders).apply();
                                updatePillVisual();
                                pushHistory(recentHistory, "T0_order[" + readyOrder[0] + "," + readyOrder[1] + "]:OK");
                                continue;
                            }
                        }
                    }
                }
            }

            // 2. Tier-1 On-Device Disjoint Merge-2 Volley (UNLOCK LOCKED TILES FIRST!) + Generator Reflex (<2ms CV, ¥0.00!)
            if ("merge2".equals(game.genre)
                    && learnedGrid != null
                    && consecutiveFails == 0
                    && stepsSinceVlm < cfg.maxStepsSinceVlm
                    && ("board".equals(lastScene) || "tutorial".equals(lastScene))) {
                List<PilotVisionCore.MergePair> volley = PilotVisionCore.findMerge2Volley(
                        beforeFrame, learnedGrid, excludedPairs, cfg.maxVolleyPairs,
                        cfg.brightNccMin, cfg.lockedUpperNccMin, cfg.enableLockedMerge);
                if (!volley.isEmpty()) {
                    beforeBmp.recycle();
                    int volleyDone = 0;
                    for (int vi = 0; vi < volley.size() && agentActive && !destroyed.get() && !isManagedBudgetExceeded(); vi++) {
                        PilotVisionCore.MergePair mp = volley.get(vi);
                        Bitmap vb = snapshotBitmap();
                        if (vb == null) break;
                        PilotVisionCore.Frame vf = PilotVisionCore.fromBitmap(vb);
                        if (vf.isBlank || !PilotVisionCore.isDragSourceValid(vf, mp.fx, mp.fy)) {
                            vb.recycle();
                            excludedPairs.add(mp.key);
                            break;
                        }
                        if (PilotVisionCore.findReadyOrderButton(vf) != null) {
                            vb.recycle();
                            break; // Stop merging immediately so Step 0 submits the ready order!
                        }
                        String tag = mp.unlocksLocked ? "0元解锁" : "0元秒合";
                        String thought = mp.unlocksLocked
                                ? "拖亮格解锁锁定元素 (" + (vi + 1) + "/" + volley.size() + ")"
                                : "极速0元连合 (" + (vi + 1) + "/" + volley.size() + ")";
                        postDanmaku(tag, thought, true);
                        boolean dispatched = execDrag(mp.fx, mp.fy, mp.tx, mp.ty, cfg.dragDurMs);
                        if (!dispatched) {
                            vb.recycle();
                            break;
                        }
                        forceNextFrame = true;
                        sleepQuiet(cfg.dragSettleMs);
                        Bitmap va = snapshotBitmap();
                        if (va == null) {
                            vb.recycle();
                            break;
                        }
                        PilotVisionCore.Frame vaf = PilotVisionCore.fromBitmap(va);
                        boolean ok = PilotVisionCore.verifyDrag(vf, vaf, mp.fx, mp.fy, mp.tx, mp.ty);
                        recordStepTelemetry("tier1", game.genre, "board", "drag",
                                new int[]{mp.fx, mp.fy, mp.tx, mp.ty}, ok, thought, 0L, null, null, null, vb, va);
                        vb.recycle();
                        va.recycle();
                        if (ok) {
                            confirmedSteps++;
                            volleyDone++;
                            stepsSinceVlm++;
                            genBurstSinceVlm = 0;
                            if (mp.unlocksLocked) {
                                synchronized (sessionLock) { session.lockedUnlocked++; }
                                lifetimeLockedUnlocked++;
                                getSharedPreferences(PREFS, MODE_PRIVATE).edit().putLong(KEY_LIFETIME_LOCKED_UNLOCKED, lifetimeLockedUnlocked).apply();
                            }
                            updatePillVisual();
                            pushHistory(recentHistory, (mp.unlocksLocked ? "T1_unlock[" : "T1_drag[") + mp.fx + "," + mp.fy + "->" + mp.tx + "," + mp.ty + "]:OK");
                        } else {
                            excludedPairs.add(mp.key);
                            break;
                        }
                    }
                    if (volleyDone > 0) {
                        continue;
                    }
                } else if (learnedGenerator != null && genBurstSinceVlm < cfg.maxGenBursts) {
                    // 2b. Zero-VLM Learned Generator Tap Reflex: spawn 2 items fast, stopping immediately if an order lights up!
                    beforeBmp.recycle();
                    int spawned = 0;
                    for (int gi = 0; gi < 2 && agentActive && !destroyed.get() && !isManagedBudgetExceeded(); gi++) {
                        Bitmap gb = snapshotBitmap();
                        if (gb == null) break;
                        PilotVisionCore.Frame gf = PilotVisionCore.fromBitmap(gb);
                        if (gf.isBlank || PilotVisionCore.findReadyOrderButton(gf) != null) {
                            gb.recycle();
                            break;
                        }
                        String thought = "极速连点发射器 (" + (gi + 1) + "/2)";
                        postDanmaku("0元产出", thought, true);
                        boolean gSent = execTap(learnedGenerator[0], learnedGenerator[1]);
                        if (!gSent) { gb.recycle(); break; }
                        forceNextFrame = true;
                        sleepQuiet(cfg.tapSettleMs);
                        Bitmap ga = snapshotBitmap();
                        if (ga == null) { gb.recycle(); break; }
                        PilotVisionCore.Frame gaf = PilotVisionCore.fromBitmap(ga);
                        boolean gOk = PilotVisionCore.verifyTap(gf, gaf, learnedGenerator[0], learnedGenerator[1]);
                        boolean orderReadyNow = PilotVisionCore.findReadyOrderButton(gaf) != null;
                        recordStepTelemetry("tier0", game.genre, "board", "tap",
                                new int[]{learnedGenerator[0], learnedGenerator[1], -1, -1}, gOk, thought, 0L, null, null, null, gb, ga);
                        gb.recycle();
                        ga.recycle();
                        if (gOk) {
                            confirmedSteps++;
                            spawned++;
                            stepsSinceVlm++;
                            updatePillVisual();
                            pushHistory(recentHistory, "T0_gen[" + learnedGenerator[0] + "," + learnedGenerator[1] + "]:OK");
                            if (orderReadyNow) break; // Order just became ready -> submit immediately!
                        } else {
                            learnedGenerator = null; // Generator depleted/moved -> let VLM inspect!
                            break;
                        }
                    }
                    genBurstSinceVlm++;
                    if (spawned > 0) {
                        continue;
                    }
                }
            }

            // 3. Tier-2 Direct Personal VLM (Hot-configurable effort & detail!)
            boolean useStrong = consecutiveFails >= 1;
            String activeModel = useStrong ? strongModel : fastModel;
            String curJpegB64;
            try {
                curJpegB64 = PilotVisionCore.encodeJpegBase64(beforeBmp, useStrong ? 80 : cfg.jpegQuality, null);
            } catch (Throwable t) {
                beforeBmp.recycle();
                sleepQuiet(220);
                continue;
            }

            if (useStrong) {
                postDanmaku(shortModelTag(activeModel, true), "切换强推理复盘上一步坐标…", false);
            } else {
                postDanmaku(shortModelTag(activeModel, false), "正在看图思考下一步…", true);
            }
            Log.i("RadarPilotV6", "Calling VLM model=" + activeModel + " game=" + game.name + " strong=" + useStrong);

            String curManagerHint;
            synchronized (sessionLock) {
                curManagerHint = session.managerHint;
            }
            PilotVlmClient.Decision dec;
            try {
                dec = PilotVlmClient.plan(
                        endpoint,
                        apiKey,
                        activeModel,
                        useStrong,
                        game.name,
                        game.genre,
                        beforeBmp.getWidth(),
                        beforeBmp.getHeight(),
                        curJpegB64,
                        useStrong ? prevMarkedB64 : null,
                        new ArrayList<>(recentHistory),
                        feedback,
                        curManagerHint,
                        cfg);
                addVlmUsage(dec.inputTokens, dec.cachedTokens, dec.outputTokens, dec.costUsd);
                synchronized (sessionLock) { session.vlmMsSum += dec.vlmMs; }
            } catch (Throwable err) {
                beforeBmp.recycle();
                String msg = err.getMessage() == null ? err.getClass().getSimpleName() : err.getMessage();
                Log.e("RadarPilotV6", "VLM call failed: " + msg);
                postDanmaku("网络异常", "模型调用失败: " + msg, false);
                consecutiveFails++;
                if (consecutiveFails >= 3) {
                    finishManagedSession("vlm_error:" + msg);
                }
                sleepQuiet(2600);
                continue;
            }

            if (!agentActive || destroyed.get()) {
                beforeBmp.recycle();
                continue;
            }

            lastScene = dec.scene;
            stepsSinceVlm = 0;
            genBurstSinceVlm = 0;
            String modelTag = shortModelTag(activeModel, useStrong);

            if (dec.activity != null) {
                postDanmaku("新活动", "发现活动: " + dec.activity, true);
            }

            // Safety gate
            if (!dec.safe || "hold".equals(dec.primary.action)) {
                recordStepTelemetry("vlm", game.genre, dec.scene, "hold", null, false,
                        "安全拦截:" + dec.safetyReason + " " + dec.thoughtZh, dec.vlmMs, activeModel, dec.progress, dec.activity, beforeBmp, null);
                beforeBmp.recycle();
                postDanmaku("安全拦截", "避开" + dec.safetyReason + " · " + dec.thoughtZh, false);
                pushHistory(recentHistory, "blocked:" + dec.safetyReason);
                safetyHoldStreak++;
                if (safetyHoldStreak >= 2) {
                    finishManagedSession("safety_" + dec.safetyReason);
                }
                sleepQuiet(2200);
                continue;
            }
            safetyHoldStreak = 0;

            if ("wait".equals(dec.primary.action)) {
                recordStepTelemetry("vlm", game.genre, dec.scene, "wait", null, false,
                        dec.thoughtZh, dec.vlmMs, activeModel, dec.progress, dec.activity, beforeBmp, null);
                beforeBmp.recycle();
                postDanmaku(modelTag, dec.thoughtZh, false);
                sleepQuiet(1350);
                continue;
            }

            // Pre-drag empty-source visual veto
            if ("drag".equals(dec.primary.action)
                    && !PilotVisionCore.isDragSourceValid(beforeFrame, dec.primary.fx, dec.primary.fy)) {
                prevMarkedB64 = PilotVisionCore.encodeJpegBase64(beforeBmp, 78,
                        new int[]{dec.primary.fx, dec.primary.fy, dec.primary.tx, dec.primary.ty});
                beforeBmp.recycle();
                consecutiveFails++;
                feedback = "REJECTED before touch: drag source [" + dec.primary.fx + "," + dec.primary.fy
                        + "] is EMPTY/UNIFORM background! Check carefully: if a glowing bag/generator or tutorial hand points at 1 tile, TAP it instead of dragging!";
                postDanmaku("视觉纠偏", "拦截空地拖拽，升级重看棋盘…", true);
                pushHistory(recentHistory, "veto_empty_drag[" + dec.primary.fx + "," + dec.primary.fy + "]");
                if (consecutiveFails >= 4) {
                    finishManagedSession("stuck_4x");
                }
                sleepQuiet(150);
                continue;
            }

            // Show SkyDive thought danmaku & execute primary gesture (<5ms AccessibilityService)
            postDanmaku(modelTag, dec.thoughtZh + " (" + dec.vlmMs + "ms)", false);
            boolean sent;
            int[] primaryCoords;
            if ("drag".equals(dec.primary.action)) {
                primaryCoords = new int[]{dec.primary.fx, dec.primary.fy, dec.primary.tx, dec.primary.ty};
                sent = execDrag(dec.primary.fx, dec.primary.fy, dec.primary.tx, dec.primary.ty, dec.primary.durMs);
            } else {
                primaryCoords = new int[]{dec.primary.px, dec.primary.py, -1, -1};
                sent = execTap(dec.primary.px, dec.primary.py);
            }

            if (!sent) {
                beforeBmp.recycle();
                postDanmaku("触控重试", "手势未送达，稍后重试", false);
                sleepQuiet(400);
                continue;
            }

            // Wait for game animation + blue touch trail settle before verifying
            forceNextFrame = true;
            sleepQuiet("drag".equals(dec.primary.action) ? cfg.dragSettleMs : cfg.tapSettleMs);
            Bitmap afterBmp = snapshotBitmap();
            if (afterBmp == null) {
                beforeBmp.recycle();
                continue;
            }
            PilotVisionCore.Frame afterFrame = PilotVisionCore.fromBitmap(afterBmp);

            boolean verified = "drag".equals(dec.primary.action)
                    ? PilotVisionCore.verifyDrag(beforeFrame, afterFrame, dec.primary.fx, dec.primary.fy, dec.primary.tx, dec.primary.ty)
                    : PilotVisionCore.verifyTap(beforeFrame, afterFrame, dec.primary.px, dec.primary.py);

            recordStepTelemetry("vlm", game.genre, dec.scene, dec.primary.action, primaryCoords, verified,
                    dec.thoughtZh, dec.vlmMs, activeModel, dec.progress, dec.activity, beforeBmp, afterBmp);
            afterBmp.recycle();

            if (verified) {
                beforeBmp.recycle();
                confirmedSteps++;
                consecutiveFails = 0;
                feedback = null;
                prevMarkedB64 = null;
                excludedPairs.clear();
                if (dec.grid != null) {
                    learnedGrid = dec.grid;
                }
                if (dec.isGenerator && "tap".equals(dec.primary.action)) {
                    learnedGenerator = new int[]{dec.primary.px, dec.primary.py};
                }
                if (dec.unlocksLocked) {
                    synchronized (sessionLock) { session.lockedUnlocked++; }
                    lifetimeLockedUnlocked++;
                    getSharedPreferences(PREFS, MODE_PRIVATE).edit().putLong(KEY_LIFETIME_LOCKED_UNLOCKED, lifetimeLockedUnlocked).apply();
                }
                if ("tap".equals(dec.primary.action) && dec.primary.py >= 130 && dec.primary.py <= 310
                        && (dec.thoughtZh.contains("订单") || dec.thoughtZh.contains("交付") || dec.thoughtZh.contains("完成") || dec.thoughtZh.contains("提交"))) {
                    synchronized (sessionLock) { session.ordersSubmitted++; }
                    lifetimeOrders++;
                    getSharedPreferences(PREFS, MODE_PRIVATE).edit().putLong(KEY_LIFETIME_ORDERS, lifetimeOrders).apply();
                }
                updatePillVisual();
                pushHistory(recentHistory, formatActionLog(dec.primary, "OK"));

                // Burst zero-extra-VLM followups immediately!
                for (int fi = 0; fi < dec.followups.size() && agentActive && !destroyed.get() && !isManagedBudgetExceeded(); fi++) {
                    PilotVlmClient.ActionItem fu = dec.followups.get(fi);
                    Bitmap fb = snapshotBitmap();
                    if (fb == null) break;
                    PilotVisionCore.Frame ff = PilotVisionCore.fromBitmap(fb);
                    if (ff.isBlank || ("drag".equals(fu.action) && !PilotVisionCore.isDragSourceValid(ff, fu.fx, fu.fy))) {
                        fb.recycle();
                        break;
                    }
                    postDanmaku("连击 0元", fu.reason, true);
                    int[] fCoords = "drag".equals(fu.action)
                            ? new int[]{fu.fx, fu.fy, fu.tx, fu.ty}
                            : new int[]{fu.px, fu.py, -1, -1};
                    boolean fSent = "drag".equals(fu.action)
                            ? execDrag(fu.fx, fu.fy, fu.tx, fu.ty, fu.durMs)
                            : execTap(fu.px, fu.py);
                    if (!fSent) {
                        fb.recycle();
                        break;
                    }
                    sleepQuiet("drag".equals(fu.action) ? 340 : 280);
                    Bitmap fa = snapshotBitmap();
                    if (fa == null) {
                        fb.recycle();
                        break;
                    }
                    PilotVisionCore.Frame faf = PilotVisionCore.fromBitmap(fa);
                    boolean fOk = "drag".equals(fu.action)
                            ? PilotVisionCore.verifyDrag(ff, faf, fu.fx, fu.fy, fu.tx, fu.ty)
                            : PilotVisionCore.verifyTap(ff, faf, fu.px, fu.py);
                    recordStepTelemetry("tier0", game.genre, dec.scene, fu.action, fCoords, fOk,
                            fu.reason, 0L, null, null, null, fb, fa);
                    fb.recycle();
                    fa.recycle();
                    if (fOk) {
                        confirmedSteps++;
                        updatePillVisual();
                        pushHistory(recentHistory, formatActionLog(fu, "OK"));
                    } else {
                        break;
                    }
                }
            } else {
                prevMarkedB64 = PilotVisionCore.encodeJpegBase64(beforeBmp, 78, primaryCoords);
                beforeBmp.recycle();

                consecutiveFails++;
                pushHistory(recentHistory, formatActionLog(dec.primary, "UNCHANGED"));
                if ("drag".equals(dec.primary.action)) {
                    feedback = "Last DRAG [" + dec.primary.fx + "," + dec.primary.fy + "]->[" + dec.primary.tx + "," + dec.primary.ty
                            + "] produced ZERO board change! Either those two tiles are NOT identical, source is locked/cobwebbed, or it's a generator to TAP (not drag). Pick a DIFFERENT move!";
                } else {
                    feedback = "Last TAP [" + dec.primary.px + "," + dec.primary.py
                            + "] produced ZERO playfield change (ignoring bottom info bar)! Do NOT repeat that tap; find the actual glowing generator, active button, or movable merge pair.";
                }
                if (consecutiveFails >= 4) {
                    finishManagedSession("stuck_4x");
                } else if (consecutiveFails >= 3) {
                    postDanmaku("换思路", "连续3次无变化，稍等刷新后重判", false);
                    sleepQuiet(900);
                }
            }
        }
    }

    private void clearShotFiles() {
        File dir = getExternalFilesDir(null);
        if (dir == null) return;
        for (String name : new String[]{"before.png", "after.png", "event.png"}) {
            try { new File(dir, name).delete(); } catch (Throwable ignored) {}
        }
    }

    private void savePngFile(String name, Bitmap src) {
        File dir = getExternalFilesDir(null);
        if (dir == null || src == null || src.isRecycled()) return;
        Bitmap scaled = null;
        try {
            int tw = Math.min(288, src.getWidth());
            int th = Math.max(1, Math.round(src.getHeight() * ((float) tw / src.getWidth())));
            scaled = (tw < src.getWidth()) ? Bitmap.createScaledBitmap(src, tw, th, true) : src;
            File tmp = new File(dir, name + ".tmp");
            File dst = new File(dir, name);
            try (FileOutputStream fos = new FileOutputStream(tmp)) {
                scaled.compress(Bitmap.CompressFormat.PNG, 100, fos);
            }
            tmp.renameTo(dst);
        } catch (Throwable ignored) {
        } finally {
            if (scaled != null && scaled != src) scaled.recycle();
        }
    }

    private void flushSessionJson() {
        File dir = getExternalFilesDir(null);
        if (dir == null) return;
        try {
            JSONObject obj = new JSONObject();
            synchronized (sessionLock) {
                obj.put("version", VERSION);
                obj.put("sessionId", session.sessionId);
                obj.put("managed", session.managed);
                obj.put("state", session.state);
                obj.put("serviceReady", serviceRunning && PilotAccessibilityService.isConnected());
                obj.put("gameId", session.gameId);
                obj.put("gameName", session.gameName);
                obj.put("genre", session.genre);
                obj.put("model", session.model);
                obj.put("startedAt", session.startedAt);
                obj.put("updatedAt", System.currentTimeMillis());
                obj.put("elapsedMs", session.startedAt > 0 ? Math.max(0L, System.currentTimeMillis() - session.startedAt) : 0L);
                obj.put("stepsExecuted", session.stepsExecuted);
                obj.put("actionsSent", session.actionsSent);
                obj.put("actionsConfirmed", session.actionsConfirmed);
                obj.put("coreConfirmed", session.coreConfirmed);
                obj.put("metaConfirmed", session.metaConfirmed);
                obj.put("vlmCalls", session.vlmCalls);
                obj.put("tier0Hits", session.tier0Hits);
                obj.put("tier1Hits", session.tier1Hits);
                obj.put("lockedUnlocked", session.lockedUnlocked);
                obj.put("ordersSubmitted", session.ordersSubmitted);
                obj.put("avgVlmMs", session.vlmCalls > 0 ? Math.round((double) session.vlmMsSum / session.vlmCalls) : 0);
                obj.put("inputTokens", session.inputTokens);
                obj.put("cachedTokens", session.cachedTokens);
                obj.put("outputTokens", session.outputTokens);
                obj.put("sessionCostUsd", session.sessionCostMicros / 1_000_000.0);
                double ltSpent = lifetimeCostMicros / 1_000_000.0;
                obj.put("lifetimeCostUsd", ltSpent);
                obj.put("lifetimeVlmCalls", lifetimeVlmCalls);
                obj.put("lifetimeInputTokens", lifetimeInTok);
                obj.put("lifetimeCachedTokens", lifetimeCachedTok);
                obj.put("lifetimeOutputTokens", lifetimeOutTok);
                obj.put("lifetimeLockedUnlocked", lifetimeLockedUnlocked);
                obj.put("lifetimeOrders", lifetimeOrders);
                obj.put("initialBalanceUsd", hotConfig.initialBalanceUsd);
                obj.put("remainingBalanceUsd", Math.max(0.0, hotConfig.initialBalanceUsd - ltSpent));
                obj.put("dailyLimitUsd", hotConfig.dailyLimitUsd);
                obj.put("hotConfigVersion", hotConfig.version);
                obj.put("hotConfigDetail", hotConfig.detail);
                obj.put("hotConfigEffort", hotConfig.effort);
                obj.put("stopReason", session.stopReason);
                obj.put("lastScene", session.lastScene);
                obj.put("progress", session.progress);
                obj.put("hasPairShots", session.hasPairShots);
                obj.put("hasEventShot", session.hasEventShot);
                obj.put("lastPairAction", session.lastPairAction);
                if (session.lastPairCoords != null) {
                    JSONArray pc = new JSONArray();
                    for (int v : session.lastPairCoords) pc.put(v);
                    obj.put("lastPairCoords", pc);
                }
                JSONArray acts = new JSONArray();
                for (String a : session.activities) acts.put(a);
                obj.put("activities", acts);
                JSONArray logs = new JSONArray();
                for (JSONObject l : session.stepLogs) logs.put(l);
                obj.put("steps", logs);
            }
            File tmp = new File(dir, "session.json.tmp");
            File dst = new File(dir, "session.json");
            try (FileOutputStream fos = new FileOutputStream(tmp)) {
                fos.write(obj.toString().getBytes(StandardCharsets.UTF_8));
            }
            tmp.renameTo(dst);
        } catch (Throwable ignored) {}
    }

    private boolean execTap(int nx, int ny) {
        float x = (nx / 1000f) * screenW;
        float y = (ny / 1000f) * screenH;
        if (overlay != null) {
            overlay.postGesture(false, x, y, x, y, 260L);
        }
        return PilotAccessibilityService.tap(x, y);
    }

    private boolean execDrag(int nfx, int nfy, int ntx, int nty, int durMs) {
        float x1 = (nfx / 1000f) * screenW;
        float y1 = (nfy / 1000f) * screenH;
        float x2 = (ntx / 1000f) * screenW;
        float y2 = (nty / 1000f) * screenH;
        long d = Math.max(200L, Math.min(800L, durMs));
        if (overlay != null) {
            overlay.postGesture(true, x1, y1, x2, y2, d);
        }
        return PilotAccessibilityService.drag(x1, y1, x2, y2, d);
    }

    private void postDanmaku(String tag, String text, boolean isFree) {
        if (overlay != null) {
            overlay.postDanmaku(tag, text, isFree);
        }
    }

    private static String shortModelTag(String model, boolean strong) {
        if (model == null || model.isEmpty()) return strong ? "强推理" : "视觉";
        int slash = model.lastIndexOf('/');
        String s = slash >= 0 ? model.substring(slash + 1) : model;
        s = s.replace("-preview", "").replace("-latest", "");
        if (s.length() > 14) s = s.substring(0, 14);
        return s;
    }

    private static void pushHistory(LinkedList<String> list, String entry) {
        list.addLast(entry);
        while (list.size() > 6) list.removeFirst();
    }

    private static String formatActionLog(PilotVlmClient.ActionItem a, String status) {
        if ("drag".equals(a.action)) {
            return "drag[" + a.fx + "," + a.fy + "->" + a.tx + "," + a.ty + "]:" + status;
        }
        return a.action + "[" + a.px + "," + a.py + "]:" + status;
    }

    private static void sleepQuiet(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        }
    }

    private void cleanupCaptureAndUi() {
        agentActive = false;
        if (virtualDisplay != null) {
            try { virtualDisplay.release(); } catch (Throwable ignored) {}
            virtualDisplay = null;
        }
        if (imageReader != null) {
            try { imageReader.close(); } catch (Throwable ignored) {}
            imageReader = null;
        }
        if (mediaProjection != null) {
            try { mediaProjection.stop(); } catch (Throwable ignored) {}
            mediaProjection = null;
        }
        if (captureThread != null) {
            try { captureThread.quitSafely(); } catch (Throwable ignored) {}
            captureThread = null;
            captureHandler = null;
        }
        synchronized (frameLock) {
            if (latestBitmap != null && !latestBitmap.isRecycled()) {
                latestBitmap.recycle();
            }
            latestBitmap = null;
        }
        if (wm != null) {
            if (overlay != null) {
                try { wm.removeView(overlay); } catch (Throwable ignored) {}
                overlay = null;
            }
            if (pillView != null) {
                try { wm.removeView(pillView); } catch (Throwable ignored) {}
                pillView = null;
            }
        }
    }

    @Override
    public void onDestroy() {
        destroyed.set(true);
        serviceRunning = false;
        agentActive = false;
        if (receiverRegistered) {
            try { unregisterReceiver(controlReceiver); } catch (Throwable ignored) {}
            receiverRegistered = false;
        }
        if (loopThread != null) {
            loopThread.interrupt();
            loopThread = null;
        }
        synchronized (sessionLock) {
            session.state = "idle";
        }
        flushSessionJson();
        cleanupCaptureAndUi();
        super.onDestroy();
    }
}
