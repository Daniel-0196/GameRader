package com.gamerader.pilot;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.LinearGradient;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RadialGradient;
import android.graphics.RectF;
import android.graphics.Shader;
import android.os.SystemClock;
import android.view.View;

import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;

/**
 * Fullscreen click-through SkyDive-style top danmaku ticker + GameLab-style 60fps
 * glowing sky-blue touch circle & tapered comet trail overlay.
 */
public final class PilotOverlayView extends View {
    private static final class Bullet {
        final String tag, text;
        final boolean isFree;
        final long startMs;
        final long lifeMs = 6200L;

        Bullet(String tag, String text, boolean isFree, long startMs) {
            this.tag = tag; this.text = text; this.isFree = isFree; this.startMs = startMs;
        }
    }

    private static final class GestureFx {
        final boolean isDrag;
        final float x1, y1, x2, y2;
        final long startMs, durMs;

        GestureFx(boolean isDrag, float x1, float y1, float x2, float y2, long startMs, long durMs) {
            this.isDrag = isDrag; this.x1 = x1; this.y1 = y1; this.x2 = x2; this.y2 = y2;
            this.startMs = startMs; this.durMs = Math.max(240L, Math.min(1000L, durMs));
        }
    }

    private final List<Bullet> bullets = new ArrayList<>();
    private GestureFx gesture = null;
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

    public PilotOverlayView(Context ctx) {
        super(ctx);
        dp = ctx.getResources().getDisplayMetrics().density;
        pillBg.setStyle(Paint.Style.FILL);
        pillBorder.setStyle(Paint.Style.STROKE);
        pillBorder.setStrokeWidth(1.1f * dp);
        tagBg.setStyle(Paint.Style.FILL);
        tagTxt.setColor(Color.WHITE);
        tagTxt.setTextSize(10f * dp);
        tagTxt.setFakeBoldText(true);
        bodyTxt.setColor(Color.parseColor("#F1F5F9"));
        bodyTxt.setTextSize(12f * dp);
        trailPaint.setStyle(Paint.Style.FILL);
        ringPaint.setStyle(Paint.Style.STROKE);
        fillPaint.setStyle(Paint.Style.FILL);
        dotPaint.setStyle(Paint.Style.FILL);
    }

    public void postDanmaku(String tag, String text, boolean isFree) {
        post(() -> {
            long now = SystemClock.uptimeMillis();
            if (text != null && !text.trim().isEmpty()) {
                bullets.add(0, new Bullet(tag == null ? "Pilot" : tag, text.trim(), isFree, now));
                while (bullets.size() > 2) bullets.remove(bullets.size() - 1);
            }
            postInvalidateOnAnimation();
        });
    }

    public void postGesture(boolean isDrag, float x1, float y1, float x2, float y2, long durMs) {
        post(() -> {
            gesture = new GestureFx(isDrag, x1, y1, x2, y2, SystemClock.uptimeMillis(), durMs);
            postInvalidateOnAnimation();
        });
    }

    private static float easeInOutCubic(float t) {
        return t < 0.5f ? 4f * t * t * t : 1f - (float) Math.pow(-2f * t + 2f, 3) / 2f;
    }

    @Override
    protected void onDraw(Canvas canvas) {
        super.onDraw(canvas);
        long now = SystemClock.uptimeMillis();
        boolean animate = false;

        // 1. Top-right SkyDive-style Danmaku Thought Stream (leaves top-left customer orders 100% clear!)
        float y = getHeight() * 0.098f;
        float maxW = getWidth() * 0.62f;
        Iterator<Bullet> it = bullets.iterator();
        while (it.hasNext()) {
            Bullet b = it.next();
            long age = now - b.startMs;
            if (age >= b.lifeMs) {
                it.remove();
                continue;
            }
            animate = true;
            float enterT = Math.min(1f, age / 200f);
            float fadeT = age > b.lifeMs - 850L ? Math.max(0f, (b.lifeMs - age) / 850f) : 1f;
            float alpha = enterT * fadeT;
            float slideX = (1f - easeInOutCubic(enterT)) * 48f * dp;

            float tagW = tagTxt.measureText(b.tag) + 11f * dp;
            float bodyW = Math.min(maxW - tagW - 20f * dp, bodyTxt.measureText(b.text));
            float pillW = Math.min(maxW, tagW + bodyW + 18f * dp);
            float pillH = 23f * dp;
            float left = getWidth() - pillW - 10f * dp + slideX;

            pillBg.setColor(Color.argb((int) (202 * alpha), 10, 17, 34));
            pillBorder.setColor(Color.argb((int) (145 * alpha), 56, 189, 248));
            rect.set(left, y, left + pillW, y + pillH);
            canvas.drawRoundRect(rect, 12.5f * dp, 12.5f * dp, pillBg);
            canvas.drawRoundRect(rect, 12.5f * dp, 12.5f * dp, pillBorder);

            tagBg.setColor(b.isFree
                    ? Color.argb((int) (230 * alpha), 14, 165, 233)
                    : Color.argb((int) (230 * alpha), 37, 99, 235));
            rect.set(left + 4f * dp, y + 4f * dp, left + 4f * dp + tagW, y + pillH - 4f * dp);
            canvas.drawRoundRect(rect, 8.5f * dp, 8.5f * dp, tagBg);

            tagTxt.setAlpha((int) (255 * alpha));
            bodyTxt.setAlpha((int) (245 * alpha));
            float baseY = y + pillH * 0.67f;
            canvas.drawText(b.tag, left + 10f * dp, baseY - 0.5f * dp, tagTxt);

            String clipped = b.text;
            while (clipped.length() > 6 && bodyTxt.measureText(clipped) > pillW - tagW - 18f * dp) {
                clipped = clipped.substring(0, clipped.length() - 2) + "…";
            }
            canvas.drawText(clipped, left + tagW + 9f * dp, baseY, bodyTxt);
            y += pillH + 5.5f * dp;
        }

        // 2. GameLab-style 60fps glowing blue touch circle + tapered comet tail
        if (gesture != null) {
            long age = now - gesture.startMs;
            long totalMs = gesture.durMs + 380L;
            if (age >= totalMs) {
                gesture = null;
            } else {
                animate = true;
                float moveT = Math.min(1f, (float) age / (float) gesture.durMs);
                float fade = age > gesture.durMs ? Math.max(0f, 1f - (float) (age - gesture.durMs) / 380f) : 1f;
                float eased = easeInOutCubic(moveT);
                float cx = gesture.x1 + (gesture.x2 - gesture.x1) * eased;
                float cy = gesture.y1 + (gesture.y2 - gesture.y1) * eased;

                if (gesture.isDrag) {
                    float tailFrac = Math.max(0f, eased - 0.56f);
                    float tx = gesture.x1 + (gesture.x2 - gesture.x1) * tailFrac;
                    float ty = gesture.y1 + (gesture.y2 - gesture.y1) * tailFrac;
                    float dx = cx - tx, dy = cy - ty;
                    float len = (float) Math.hypot(dx, dy);
                    if (len > 3f) {
                        float nx = -dy / len, ny = dx / len;
                        float headR = 11.5f * dp, tailR = 1.4f * dp;
                        trailPath.reset();
                        trailPath.moveTo(tx + nx * tailR, ty + ny * tailR);
                        trailPath.lineTo(cx + nx * headR, cy + ny * headR);
                        trailPath.lineTo(cx - nx * headR, cy - ny * headR);
                        trailPath.lineTo(tx - nx * tailR, ty - ny * tailR);
                        trailPath.close();
                        trailPaint.setShader(new LinearGradient(
                                tx, ty, cx, cy,
                                Color.argb(0, 37, 99, 235),
                                Color.argb((int) (210 * fade), 56, 189, 248),
                                Shader.TileMode.CLAMP));
                        canvas.drawPath(trailPath, trailPaint);
                    }
                }

                float rippleT = Math.min(1f, (float) age / 480f);
                float baseR = 17f * dp;
                ringPaint.setStrokeWidth(2.4f * dp * (1f - rippleT * 0.5f));
                ringPaint.setColor(Color.argb((int) (175 * (1f - rippleT) * fade), 56, 189, 248));
                canvas.drawCircle(cx, cy, baseR + rippleT * 28f * dp, ringPaint);

                fillPaint.setShader(new RadialGradient(
                        cx, cy, baseR,
                        new int[]{
                                Color.argb((int) (200 * fade), 186, 230, 253),
                                Color.argb((int) (130 * fade), 56, 189, 248),
                                Color.argb((int) (45 * fade), 37, 99, 235)
                        },
                        new float[]{0f, 0.55f, 1f},
                        Shader.TileMode.CLAMP));
                canvas.drawCircle(cx, cy, baseR, fillPaint);

                ringPaint.setStrokeWidth(2.2f * dp);
                ringPaint.setColor(Color.argb((int) (245 * fade), 125, 211, 252));
                canvas.drawCircle(cx, cy, baseR, ringPaint);

                dotPaint.setColor(Color.argb((int) (245 * fade), 240, 249, 255));
                canvas.drawCircle(cx, cy, 3.2f * dp, dotPaint);
            }
        }

        if (animate) postInvalidateOnAnimation();
    }
}
