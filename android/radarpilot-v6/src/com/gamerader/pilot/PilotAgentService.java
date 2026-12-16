package com.gamerader.pilot;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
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
import android.util.TypedValue;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowManager;
import android.widget.TextView;

import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedList;
import java.util.List;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * RadarPilot v6 On-Device Autonomous Agent Foreground Service:
 * - Native MediaProjection VirtualDisplay + ImageReader (<10ms zero-ADB capture)
 * - Fullscreen click-through SkyDive danmaku + 60fps GameLab blue touch circle & comet trail
 * - Draggable right-edge Start/Pause floating pill
 * - Three-tier SkyDive decision loop: Blank-guard -> On-device Merge-2 Volley (0 VLM) ->
 *   Gemini 3.6 Flash primary + automatic Gemini 3.1 Pro visual-retry escalation.
 */
public final class PilotAgentService extends Service {
    public static final String PREFS = "radarpilot_v6";
    public static final String KEY_PROVIDER = "provider_idx";
    public static final String KEY_ENDPOINT = "endpoint";
    public static final String KEY_API_KEY = "api_key";
    public static final String KEY_FAST_MODEL = "fast_model";
    public static final String KEY_STRONG_MODEL = "strong_model";
    public static final String KEY_GENRE = "default_genre";

    public static final String DEFAULT_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";
    public static final String DEFAULT_FAST_MODEL = "gemini-2.5-flash";
    public static final String DEFAULT_STRONG_MODEL = "gemini-2.5-pro";
    public static final String DEFAULT_GENRE = "merge2";

    public static final String ACTION_START = "com.gamerader.pilot.START";
    public static final String ACTION_STOP = "com.gamerader.pilot.STOP";
    public static final String EXTRA_RESULT_CODE = "result_code";
    public static final String EXTRA_RESULT_DATA = "result_data";

    private static final String CHANNEL_ID = "radarpilot_v6_channel";
    private static final int NOTIF_ID = 6001;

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
    private long latestFrameMs = 0L;

    private int screenW = 720;
    private int screenH = 1280;
    private int capW = 432;
    private int capH = 768;

    private final AtomicBoolean destroyed = new AtomicBoolean(false);
    private volatile int loopGen = 0;
    private Thread loopThread;
    private volatile int confirmedSteps = 0;
    private volatile int totalAttempts = 0;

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
        cleanupCaptureAndUi();

        wm = (WindowManager) getSystemService(WINDOW_SERVICE);
        DisplayMetrics dm = new DisplayMetrics();
        wm.getDefaultDisplay().getRealMetrics(dm);
        screenW = Math.max(360, dm.widthPixels);
        screenH = Math.max(640, dm.heightPixels);

        float scale = Math.min(1f, 432f / (float) screenW);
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
        startLoopThread();

        if (overlay != null) {
            overlay.postDanmaku("v6.0", "已就绪 · 切入游戏后点右侧「▶ 开跑」", true);
        }
        return START_NOT_STICKY;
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
                .setContentTitle("RadarPilot v6 引擎运行中")
                .setContentText("端侧实时看图 + 无障碍触控 · 点击返回配置")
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
                latestFrameMs = System.currentTimeMillis();
            }
        } catch (Throwable ignored) {
            // Skip transient surface resize frame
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

        // 1. Fullscreen click-through SkyDive danmaku + 60fps blue touch trail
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

        // 2. Draggable right-edge floating Start/Pause pill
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
                                toggleAgent();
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

    private void toggleAgent() {
        if (!agentActive) {
            if (!PilotAccessibilityService.isConnected()) {
                if (overlay != null) {
                    overlay.postDanmaku("提示", "请先在设置中开启「RadarPilot 极速触控引擎」", false);
                }
                return;
            }
            String key = getSharedPreferences(PREFS, MODE_PRIVATE).getString(KEY_API_KEY, "").trim();
            if (key.isEmpty()) {
                if (overlay != null) {
                    overlay.postDanmaku("提示", "请先长按悬浮球返回配置填入 API Key", false);
                }
                return;
            }
            agentActive = true;
            if (overlay != null) {
                overlay.postDanmaku("v6.0", "接管启动！实时看图 + 极速操控中", true);
            }
        } else {
            agentActive = false;
            if (overlay != null) {
                overlay.postDanmaku("暂停", "已暂停操作 · 点悬浮球随时恢复", false);
            }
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
                pillView.setText("⏸ 跑中 · " + confirmedSteps);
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
        final String name;
        final String genre;
        final boolean isSystemOrSelf;

        GameProfile(String name, String genre, boolean isSystemOrSelf) {
            this.name = name;
            this.genre = genre;
            this.isSystemOrSelf = isSystemOrSelf;
        }
    }

    private GameProfile resolveForegroundGame(String pkg, String fallbackGenre) {
        if (MainActivity.isVisible()) {
            return new GameProfile("配置页", fallbackGenre, true);
        }
        if (pkg == null) pkg = "";
        String lower = pkg.toLowerCase();
        if (lower.contains("launcher")
                || lower.equals("com.android.settings")
                || lower.equals("com.android.packageinstaller")
                || lower.equals("com.google.android.packageinstaller")
                || lower.equals("com.android.permissioncontroller")) {
            return new GameProfile("桌面/设置", fallbackGenre, true);
        }
        if (lower.isEmpty() || "com.gamerader.pilot".equals(lower)) {
            // SurfaceView/Unity games occasionally omit window-state events right after overlay/activity dismissal
            return new GameProfile("当前游戏", fallbackGenre, false);
        }
        if (lower.contains("fatmerge")) return new GameProfile("Tasty Travels", "merge2", false);
        if (lower.contains("foodstars")) return new GameProfile("Foodstars", "merge2", false);
        if (lower.contains("flambe")) return new GameProfile("Flambé", "merge2", false);
        if (lower.contains("merge.foodie") || lower.contains("yumtopia")) return new GameProfile("Yumtopia", "merge2", false);
        if (lower.contains("royalmatch")) return new GameProfile("Royal Match", "match3", false);
        if (lower.contains("monopolygo")) return new GameProfile("Monopoly GO!", "board_dice", false);

        int dot = pkg.lastIndexOf('.');
        String shortName = (dot >= 0 && dot + 1 < pkg.length()) ? pkg.substring(dot + 1) : pkg;
        return new GameProfile(shortName, fallbackGenre, false);
    }

    private void runAutonomousLoop(int myGen) {
        String lastPkg = "";
        PilotVisionCore.Grid learnedGrid = null;
        String lastScene = "board";
        int consecutiveFails = 0;
        int stepsSinceVlm = 0;
        String feedback = null;
        String prevMarkedB64 = null;
        LinkedList<String> recentHistory = new LinkedList<>();
        Set<String> excludedPairs = new HashSet<>();
        long lastWaitingNoticeMs = 0L;

        while (!destroyed.get() && loopGen == myGen) {
            if (!agentActive) {
                sleepQuiet(220);
                continue;
            }
            if (!PilotAccessibilityService.isConnected()) {
                postDanmaku("警告", "无障碍服务已断开，自动暂停", false);
                agentActive = false;
                updatePillVisual();
                sleepQuiet(500);
                continue;
            }

            SharedPreferences sp = getSharedPreferences(PREFS, MODE_PRIVATE);
            String endpoint = sp.getString(KEY_ENDPOINT, DEFAULT_ENDPOINT).trim();
            String apiKey = sp.getString(KEY_API_KEY, "").trim();
            String fastModel = sp.getString(KEY_FAST_MODEL, DEFAULT_FAST_MODEL).trim();
            String strongModel = sp.getString(KEY_STRONG_MODEL, DEFAULT_STRONG_MODEL).trim();
            String defaultGenre = sp.getString(KEY_GENRE, DEFAULT_GENRE).trim();
            if (endpoint.isEmpty()) endpoint = DEFAULT_ENDPOINT;
            if (fastModel.isEmpty()) fastModel = DEFAULT_FAST_MODEL;
            if (strongModel.isEmpty()) strongModel = DEFAULT_STRONG_MODEL;
            if (apiKey.isEmpty()) {
                postDanmaku("提示", "未配置 API Key，已暂停", false);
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

            if (!curPkg.equals(lastPkg)) {
                lastPkg = curPkg;
                learnedGrid = null;
                lastScene = "board";
                consecutiveFails = 0;
                stepsSinceVlm = 0;
                feedback = null;
                prevMarkedB64 = null;
                recentHistory.clear();
                excludedPairs.clear();
                postDanmaku(game.name, "识别游戏 [" + game.genre + "]，开始自主推进", true);
            }

            Bitmap beforeBmp = snapshotBitmap();
            if (beforeBmp == null) {
                sleepQuiet(250);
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
                postDanmaku(game.name, "画面黑屏/加载中，0元等待渲染…", true);
                sleepQuiet(1800);
                continue;
            }

            // 2. Tier-1 On-Device Disjoint Merge-2 Volley (<1.5ms CV, ¥0.00!)
            if ("merge2".equals(game.genre)
                    && learnedGrid != null
                    && consecutiveFails == 0
                    && stepsSinceVlm < 4
                    && ("board".equals(lastScene) || "tutorial".equals(lastScene))) {
                List<PilotVisionCore.MergePair> volley = PilotVisionCore.findMerge2Volley(
                        beforeFrame, learnedGrid, excludedPairs, 3);
                if (!volley.isEmpty()) {
                    beforeBmp.recycle();
                    int volleyDone = 0;
                    for (int vi = 0; vi < volley.size() && agentActive && !destroyed.get(); vi++) {
                        PilotVisionCore.MergePair mp = volley.get(vi);
                        Bitmap vb = snapshotBitmap();
                        if (vb == null) break;
                        PilotVisionCore.Frame vf = PilotVisionCore.fromBitmap(vb);
                        vb.recycle();
                        if (vf.isBlank || !PilotVisionCore.isDragSourceValid(vf, mp.fx, mp.fy)) {
                            excludedPairs.add(mp.key);
                            break;
                        }
                        postDanmaku("0元连合", "本地CV直合 (" + (vi + 1) + "/" + volley.size() + ")", true);
                        boolean dispatched = execDrag(mp.fx, mp.fy, mp.tx, mp.ty, 330);
                        if (!dispatched) break;
                        sleepQuiet(420);
                        Bitmap va = snapshotBitmap();
                        if (va == null) break;
                        PilotVisionCore.Frame vaf = PilotVisionCore.fromBitmap(va);
                        va.recycle();
                        totalAttempts++;
                        if (PilotVisionCore.verifyDrag(vf, vaf, mp.fx, mp.fy, mp.tx, mp.ty)) {
                            confirmedSteps++;
                            volleyDone++;
                            stepsSinceVlm++;
                            updatePillVisual();
                            pushHistory(recentHistory, "T1_drag[" + mp.fx + "," + mp.fy + "->" + mp.tx + "," + mp.ty + "]:OK");
                        } else {
                            excludedPairs.add(mp.key);
                            break;
                        }
                    }
                    if (volleyDone > 0) {
                        continue;
                    }
                }
            }

            // 3. Tier-2 Direct Frontier VLM (Gemini 3.6 Flash primary -> Gemini 3.1 Pro escalation on retry)
            boolean useStrong = consecutiveFails >= 1;
            String activeModel = useStrong ? strongModel : fastModel;
            String curJpegB64;
            try {
                curJpegB64 = PilotVisionCore.encodeJpegBase64(beforeBmp, 78, null);
            } catch (Throwable t) {
                beforeBmp.recycle();
                sleepQuiet(300);
                continue;
            }

            if (useStrong) {
                postDanmaku(shortModelTag(activeModel, true), "切换强推理复盘上一步坐标…", false);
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
                        curJpegB64,
                        useStrong ? prevMarkedB64 : null,
                        new ArrayList<>(recentHistory),
                        feedback);
            } catch (Throwable err) {
                beforeBmp.recycle();
                String msg = err.getMessage() == null ? err.getClass().getSimpleName() : err.getMessage();
                postDanmaku("网络异常", "模型调用失败: " + msg, false);
                sleepQuiet(2600);
                continue;
            }

            if (!agentActive || destroyed.get()) {
                beforeBmp.recycle();
                continue;
            }

            lastScene = dec.scene;
            stepsSinceVlm = 0;
            String modelTag = shortModelTag(activeModel, useStrong);

            // Safety gate
            if (!dec.safe || "hold".equals(dec.primary.action)) {
                beforeBmp.recycle();
                postDanmaku("安全拦截", "避开" + dec.safetyReason + " · " + dec.thoughtZh, false);
                pushHistory(recentHistory, "blocked:" + dec.safetyReason);
                sleepQuiet(2400);
                continue;
            }

            if ("wait".equals(dec.primary.action)) {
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
                sleepQuiet(150);
                continue;
            }

            // Show SkyDive thought danmaku & execute primary gesture (<5ms AccessibilityService)
            postDanmaku(modelTag, dec.thoughtZh + " (" + dec.vlmMs + "ms)", false);
            boolean sent;
            if ("drag".equals(dec.primary.action)) {
                sent = execDrag(dec.primary.fx, dec.primary.fy, dec.primary.tx, dec.primary.ty, dec.primary.durMs);
            } else {
                sent = execTap(dec.primary.px, dec.primary.py);
            }

            if (!sent) {
                beforeBmp.recycle();
                postDanmaku("触控重试", "手势未送达，稍后重试", false);
                sleepQuiet(400);
                continue;
            }

            // Wait for game animation + blue touch trail fadeout (380ms) before verifying
            sleepQuiet(430);
            Bitmap afterBmp = snapshotBitmap();
            if (afterBmp == null) {
                beforeBmp.recycle();
                continue;
            }
            PilotVisionCore.Frame afterFrame = PilotVisionCore.fromBitmap(afterBmp);
            afterBmp.recycle();
            totalAttempts++;

            boolean verified = "drag".equals(dec.primary.action)
                    ? PilotVisionCore.verifyDrag(beforeFrame, afterFrame, dec.primary.fx, dec.primary.fy, dec.primary.tx, dec.primary.ty)
                    : PilotVisionCore.verifyTap(beforeFrame, afterFrame, dec.primary.px, dec.primary.py);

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
                updatePillVisual();
                pushHistory(recentHistory, formatActionLog(dec.primary, "OK"));

                // Burst zero-extra-VLM followups immediately!
                for (int fi = 0; fi < dec.followups.size() && agentActive && !destroyed.get(); fi++) {
                    PilotVlmClient.ActionItem fu = dec.followups.get(fi);
                    Bitmap fb = snapshotBitmap();
                    if (fb == null) break;
                    PilotVisionCore.Frame ff = PilotVisionCore.fromBitmap(fb);
                    fb.recycle();
                    if (ff.isBlank) break;
                    if ("drag".equals(fu.action) && !PilotVisionCore.isDragSourceValid(ff, fu.fx, fu.fy)) {
                        break;
                    }
                    postDanmaku("连击 0元", fu.reason, true);
                    boolean fSent = "drag".equals(fu.action)
                            ? execDrag(fu.fx, fu.fy, fu.tx, fu.ty, fu.durMs)
                            : execTap(fu.px, fu.py);
                    if (!fSent) break;
                    sleepQuiet(420);
                    Bitmap fa = snapshotBitmap();
                    if (fa == null) break;
                    PilotVisionCore.Frame faf = PilotVisionCore.fromBitmap(fa);
                    fa.recycle();
                    totalAttempts++;
                    boolean fOk = "drag".equals(fu.action)
                            ? PilotVisionCore.verifyDrag(ff, faf, fu.fx, fu.fy, fu.tx, fu.ty)
                            : PilotVisionCore.verifyTap(ff, faf, fu.px, fu.py);
                    if (fOk) {
                        confirmedSteps++;
                        updatePillVisual();
                        pushHistory(recentHistory, formatActionLog(fu, "OK"));
                    } else {
                        break;
                    }
                }
            } else {
                // Visual failure memory: draw blue circle/line of failed attempt onto beforeBmp!
                int[] mark = "drag".equals(dec.primary.action)
                        ? new int[]{dec.primary.fx, dec.primary.fy, dec.primary.tx, dec.primary.ty}
                        : new int[]{dec.primary.px, dec.primary.py, -1, -1};
                prevMarkedB64 = PilotVisionCore.encodeJpegBase64(beforeBmp, 78, mark);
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
                if (consecutiveFails >= 3) {
                    postDanmaku("换思路", "连续3次无变化，稍等刷新后重判", false);
                    sleepQuiet(900);
                }
            }
        }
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
        if (loopThread != null) {
            loopThread.interrupt();
            loopThread = null;
        }
        cleanupCaptureAndUi();
        super.onDestroy();
    }
}
