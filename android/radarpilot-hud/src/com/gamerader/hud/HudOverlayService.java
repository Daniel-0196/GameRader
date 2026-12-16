package com.gamerader.hud;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.LinearGradient;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PixelFormat;
import android.graphics.RadialGradient;
import android.graphics.RectF;
import android.graphics.Shader;
import android.os.Build;
import android.os.IBinder;
import android.os.SystemClock;
import android.provider.Settings;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;

import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;

public class HudOverlayService extends Service {
    public static final String ACTION_EVENT = "com.gamerader.hud.EVENT";
    private static final String CHANNEL_ID = "radarpilot_hud_ch";

    private WindowManager wm;
    private HudOverlayView overlayView;
    private BroadcastReceiver receiver;

    @Override
    public void onCreate() {
        super.onCreate();
        startAsForeground();
        if (Settings.canDrawOverlays(this)) {
            attachOverlay();
        }
        receiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                if (intent == null || !ACTION_EVENT.equals(intent.getAction())) return;
                if (overlayView == null && Settings.canDrawOverlays(HudOverlayService.this)) {
                    attachOverlay();
                }
                if (overlayView != null) {
                    String txt = intent.getStringExtra("txt");
                    String tier = intent.getStringExtra("tier");
                    String act = intent.getStringExtra("act");
                    int x1 = intent.getIntExtra("x1", -1);
                    int y1 = intent.getIntExtra("y1", -1);
                    int x2 = intent.getIntExtra("x2", -1);
                    int y2 = intent.getIntExtra("y2", -1);
                    int dur = intent.getIntExtra("dur", 380);
                    overlayView.pushEvent(txt, tier, act, x1, y1, x2, y2, dur);
                }
            }
        };
        IntentFilter filter = new IntentFilter(ACTION_EVENT);
        if (Build.VERSION.SDK_INT >= 33) {
            registerReceiver(receiver, filter, Context.RECEIVER_EXPORTED);
        } else {
            registerReceiver(receiver, filter);
        }
    }

    private void startAsForeground() {
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm != null) {
                NotificationChannel ch = new NotificationChannel(
                        CHANNEL_ID, "RadarPilot HUD", NotificationManager.IMPORTANCE_MIN);
                nm.createNotificationChannel(ch);
            }
            Notification n = new Notification.Builder(this, CHANNEL_ID)
                    .setContentTitle("RadarPilot HUD")
                    .setContentText("顶层思考弹幕与蓝色触控轨迹运行中")
                    .setSmallIcon(android.R.drawable.ic_menu_view)
                    .build();
            startForeground(5701, n);
        }
    }

    private void attachOverlay() {
        if (overlayView != null) return;
        wm = (WindowManager) getSystemService(WINDOW_SERVICE);
        if (wm == null) return;
        overlayView = new HudOverlayView(this);
        WindowManager.LayoutParams lp = new WindowManager.LayoutParams(
                WindowManager.LayoutParams.MATCH_PARENT,
                WindowManager.LayoutParams.MATCH_PARENT,
                Build.VERSION.SDK_INT >= 26
                        ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                        : WindowManager.LayoutParams.TYPE_PHONE,
                WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
                        | WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                        | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN
                        | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
                PixelFormat.TRANSLUCENT);
        lp.gravity = Gravity.TOP | Gravity.START;
        wm.addView(overlayView, lp);
        overlayView.pushEvent("RadarPilot HUD v5.7 浮层已就绪", "HUD", "", -1, -1, -1, -1, 0);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (overlayView == null && Settings.canDrawOverlays(this)) {
            attachOverlay();
        }
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        if (receiver != null) {
            try { unregisterReceiver(receiver); } catch (Exception ignored) {}
        }
        if (wm != null && overlayView != null) {
            try { wm.removeView(overlayView); } catch (Exception ignored) {}
            overlayView = null;
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    static final class DanmakuItem {
        final String tier;
        final String text;
        final long startMs;
        final long lifeMs = 6800L;

        DanmakuItem(String tier, String text, long startMs) {
            this.tier = tier == null ? "" : tier;
            this.text = text == null ? "" : text;
            this.startMs = startMs;
        }
    }

    static final class GestureAnim {
        final boolean isDrag;
        final float x1, y1, x2, y2;
        final long startMs;
        final long durMs;

        GestureAnim(boolean isDrag, float x1, float y1, float x2, float y2, long startMs, long durMs) {
            this.isDrag = isDrag;
            this.x1 = x1;
            this.y1 = y1;
            this.x2 = x2;
            this.y2 = y2;
            this.startMs = startMs;
            this.durMs = Math.max(260L, Math.min(1200L, durMs));
        }
    }

    static final class HudOverlayView extends View {
        private final List<DanmakuItem> bullets = new ArrayList<>();
        private GestureAnim gesture = null;
        private final Paint pillBg = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint pillBorder = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint tagBg = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint tagTxt = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint bodyTxt = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint trailPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint ringPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint fillPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint dotPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final RectF rect = new RectF();
        private final Path trailPath = new Path();
        private final float dp;

        HudOverlayView(Context ctx) {
            super(ctx);
            dp = ctx.getResources().getDisplayMetrics().density;
            pillBg.setStyle(Paint.Style.FILL);
            pillBorder.setStyle(Paint.Style.STROKE);
            pillBorder.setStrokeWidth(1.2f * dp);
            tagBg.setStyle(Paint.Style.FILL);

            tagTxt.setColor(Color.WHITE);
            tagTxt.setTextSize(10.5f * dp);
            tagTxt.setFakeBoldText(true);

            bodyTxt.setColor(Color.parseColor("#F1F5F9"));
            bodyTxt.setTextSize(12f * dp);

            trailPaint.setStyle(Paint.Style.FILL);
            ringPaint.setStyle(Paint.Style.STROKE);
            fillPaint.setStyle(Paint.Style.FILL);
            dotPaint.setStyle(Paint.Style.FILL);
        }

        void pushEvent(String txt, String tier, String act, int x1, int y1, int x2, int y2, int dur) {
            long now = SystemClock.uptimeMillis();
            if (txt != null && !txt.trim().isEmpty()) {
                bullets.add(0, new DanmakuItem(tier, txt.trim(), now));
                while (bullets.size() > 3) {
                    bullets.remove(bullets.size() - 1);
                }
            }
            if (x1 >= 0 && y1 >= 0) {
                boolean isDrag = "drag".equals(act) && x2 >= 0 && y2 >= 0 && Math.hypot(x2 - x1, y2 - y1) > 12;
                gesture = new GestureAnim(isDrag, x1, y1, isDrag ? x2 : x1, isDrag ? y2 : y1, now, dur > 0 ? dur : 420);
            }
            postInvalidateOnAnimation();
        }

        private static float easeInOutCubic(float t) {
            return t < 0.5f ? 4f * t * t * t : 1f - (float) Math.pow(-2f * t + 2f, 3) / 2f;
        }

        @Override
        protected void onDraw(Canvas canvas) {
            super.onDraw(canvas);
            long now = SystemClock.uptimeMillis();
            boolean keepAnimating = false;

            // 1. SkyDive-style top translucent danmaku ticker (max 3 lines, auto-fade)
            float yCursor = 34f * dp;
            float maxW = getWidth() - 24f * dp;
            Iterator<DanmakuItem> it = bullets.iterator();
            while (it.hasNext()) {
                DanmakuItem b = it.next();
                long age = now - b.startMs;
                if (age >= b.lifeMs) {
                    it.remove();
                    continue;
                }
                keepAnimating = true;
                float enterT = Math.min(1f, age / 240f);
                float fadeT = age > b.lifeMs - 900L ? Math.max(0f, (b.lifeMs - age) / 900f) : 1f;
                float alpha = enterT * fadeT;
                float slideX = (1f - easeInOutCubic(enterT)) * 64f * dp;

                String tag = b.tier.isEmpty() ? "Pilot" : b.tier;
                float tagW = tagTxt.measureText(tag) + 14f * dp;
                float bodyW = Math.min(maxW - tagW - 24f * dp, bodyTxt.measureText(b.text));
                float pillW = Math.min(maxW, tagW + bodyW + 22f * dp);
                float pillH = 26f * dp;
                float left = 12f * dp + slideX;

                pillBg.setColor(Color.argb((int) (198 * alpha), 11, 18, 36));
                pillBorder.setColor(Color.argb((int) (155 * alpha), 56, 189, 248));
                rect.set(left, yCursor, left + pillW, yCursor + pillH);
                canvas.drawRoundRect(rect, 13f * dp, 13f * dp, pillBg);
                canvas.drawRoundRect(rect, 13f * dp, 13f * dp, pillBorder);

                boolean isFree = tag.contains("Rust") || tag.contains("0元") || tag.contains("T0");
                tagBg.setColor(isFree
                        ? Color.argb((int) (225 * alpha), 14, 165, 233)
                        : Color.argb((int) (225 * alpha), 59, 130, 246));
                rect.set(left + 4f * dp, yCursor + 4f * dp, left + 4f * dp + tagW, yCursor + pillH - 4f * dp);
                canvas.drawRoundRect(rect, 9f * dp, 9f * dp, tagBg);

                tagTxt.setAlpha((int) (255 * alpha));
                bodyTxt.setAlpha((int) (245 * alpha));
                float baseY = yCursor + pillH * 0.67f;
                canvas.drawText(tag, left + 11f * dp, baseY - 0.5f * dp, tagTxt);

                // Clip body text neatly inside pill
                String clipped = b.text;
                while (clipped.length() > 6 && bodyTxt.measureText(clipped) > pillW - tagW - 20f * dp) {
                    clipped = clipped.substring(0, clipped.length() - 2) + "…";
                }
                canvas.drawText(clipped, left + tagW + 10f * dp, baseY, bodyTxt);
                yCursor += pillH + 6f * dp;
            }

            // 2. GameLab-style 60fps glowing blue touch circle + tapered comet trail
            if (gesture != null) {
                long age = now - gesture.startMs;
                long totalMs = gesture.durMs + 420L;
                if (age >= totalMs) {
                    gesture = null;
                } else {
                    keepAnimating = true;
                    float moveT = Math.min(1f, (float) age / (float) gesture.durMs);
                    float tailFade = age > gesture.durMs
                            ? Math.max(0f, 1f - (float) (age - gesture.durMs) / 420f)
                            : 1f;
                    float eased = easeInOutCubic(moveT);
                    float cx = gesture.x1 + (gesture.x2 - gesture.x1) * eased;
                    float cy = gesture.y1 + (gesture.y2 - gesture.y1) * eased;

                    if (gesture.isDrag) {
                        float tailFrac = Math.max(0f, eased - 0.55f);
                        float tx = gesture.x1 + (gesture.x2 - gesture.x1) * tailFrac;
                        float ty = gesture.y1 + (gesture.y2 - gesture.y1) * tailFrac;
                        float dx = cx - tx, dy = cy - ty;
                        float len = (float) Math.hypot(dx, dy);
                        if (len > 3f) {
                            float nx = -dy / len, ny = dx / len;
                            float headR = 11f * dp;
                            float tailR = 1.5f * dp;
                            trailPath.reset();
                            trailPath.moveTo(tx + nx * tailR, ty + ny * tailR);
                            trailPath.lineTo(cx + nx * headR, cy + ny * headR);
                            trailPath.lineTo(cx - nx * headR, cy - ny * headR);
                            trailPath.lineTo(tx - nx * tailR, ty - ny * tailR);
                            trailPath.close();
                            trailPaint.setShader(new LinearGradient(
                                    tx, ty, cx, cy,
                                    Color.argb(0, 37, 99, 235),
                                    Color.argb((int) (205 * tailFade), 56, 189, 248),
                                    Shader.TileMode.CLAMP));
                            canvas.drawPath(trailPath, trailPaint);
                        }
                    }

                    // Expanding soft blue ripple
                    float rippleT = Math.min(1f, (float) age / 520f);
                    float baseR = 17f * dp;
                    ringPaint.setStrokeWidth(2.4f * dp * (1f - rippleT * 0.5f));
                    ringPaint.setColor(Color.argb((int) (170 * (1f - rippleT) * tailFade), 56, 189, 248));
                    canvas.drawCircle(cx, cy, baseR + rippleT * 28f * dp, ringPaint);

                    // Translucent luminous blue touch circle
                    fillPaint.setShader(new RadialGradient(
                            cx, cy, baseR,
                            new int[]{
                                    Color.argb((int) (195 * tailFade), 186, 230, 253),
                                    Color.argb((int) (125 * tailFade), 56, 189, 248),
                                    Color.argb((int) (45 * tailFade), 37, 99, 235)
                            },
                            new float[]{0f, 0.55f, 1f},
                            Shader.TileMode.CLAMP));
                    canvas.drawCircle(cx, cy, baseR, fillPaint);

                    ringPaint.setStrokeWidth(2.2f * dp);
                    ringPaint.setColor(Color.argb((int) (240 * tailFade), 125, 211, 252));
                    canvas.drawCircle(cx, cy, baseR, ringPaint);

                    dotPaint.setColor(Color.argb((int) (245 * tailFade), 240, 249, 255));
                    canvas.drawCircle(cx, cy, 3.2f * dp, dotPaint);
                }
            }

            if (keepAnimating) {
                postInvalidateOnAnimation();
            }
        }
    }
}
