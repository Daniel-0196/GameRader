package com.gamerader.hud;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.view.Gravity;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

public class MainActivity extends Activity {
    private TextView statusView;
    private Button actionBtn;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setGravity(Gravity.CENTER);
        root.setBackgroundColor(Color.parseColor("#0B1020"));
        root.setPadding(64, 64, 64, 64);

        TextView title = new TextView(this);
        title.setText("RadarPilot HUD v5.7");
        title.setTextColor(Color.parseColor("#E0F2FE"));
        title.setTextSize(22f);
        title.setGravity(Gravity.CENTER);
        root.addView(title);

        statusView = new TextView(this);
        statusView.setTextColor(Color.parseColor("#94A3B8"));
        statusView.setTextSize(14f);
        statusView.setGravity(Gravity.CENTER);
        statusView.setPadding(0, 28, 0, 44);
        root.addView(statusView);

        actionBtn = new Button(this);
        actionBtn.setAllCaps(false);
        actionBtn.setBackgroundColor(Color.parseColor("#2563EB"));
        actionBtn.setTextColor(Color.WHITE);
        actionBtn.setPadding(36, 20, 36, 20);
        root.addView(actionBtn);

        Button testBtn = new Button(this);
        testBtn.setText("测试弹幕 + 蓝色拖尾");
        testBtn.setAllCaps(false);
        testBtn.setBackgroundColor(Color.parseColor("#1E293B"));
        testBtn.setTextColor(Color.parseColor("#38BDF8"));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.topMargin = 28;
        testBtn.setLayoutParams(lp);
        testBtn.setOnClickListener(v -> {
            Intent ev = new Intent(HudOverlayService.ACTION_EVENT);
            ev.setPackage(getPackageName());
            ev.putExtra("txt", "RadarPilot 顶层弹幕与蓝色触控拖尾已就绪");
            ev.putExtra("tier", "Rust 0元");
            ev.putExtra("act", "drag");
            ev.putExtra("x1", 220);
            ev.putExtra("y1", 680);
            ev.putExtra("x2", 520);
            ev.putExtra("y2", 520);
            ev.putExtra("dur", 560);
            sendBroadcast(ev);
        });
        root.addView(testBtn);

        setContentView(root);
        refreshState();
    }

    @Override
    protected void onResume() {
        super.onResume();
        refreshState();
    }

    private void refreshState() {
        if (Settings.canDrawOverlays(this)) {
            startOverlayService();
            statusView.setText("已开启顶层弹幕与蓝色触控浮层\n（完全穿透点击，不影响任何游戏操作）\n直接切回桌面/游戏观战即可");
            actionBtn.setText("返回后台观战");
            actionBtn.setOnClickListener(v -> moveTaskToBack(true));
        } else {
            statusView.setText("请先授予“显示在其他应用上层”悬浮窗权限\n授权后即可在所有游戏顶层显示思考弹幕与蓝色触控轨迹");
            actionBtn.setText("前往开启悬浮窗权限");
            actionBtn.setOnClickListener(v -> {
                Intent i = new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                        Uri.parse("package:" + getPackageName()));
                startActivity(i);
            });
        }
    }

    private void startOverlayService() {
        Intent svc = new Intent(this, HudOverlayService.class);
        if (Build.VERSION.SDK_INT >= 26) {
            startForegroundService(svc);
        } else {
            startService(svc);
        }
    }
}
