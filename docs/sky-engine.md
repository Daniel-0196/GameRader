# SkyEngine — 低资源 SkyDive 风格云手机自主游戏引擎

SkyEngine 是面向低配置无 GPU Linux 主机（实测香港节点：**2 vCPU、895 MiB 内存、无独显**）的新一代跨游戏视觉 AI 自主游玩引擎，替代原先依赖 `SmolLM2-135M` + `SmolVLM-256M` + 逐像素 SHA 锁（`pulse-lock` / `still-board`）与 68.5s 盲等的高开销脆弱链路，同时完整保留原有日报服务（`game-radar.service`）、历史数据与 `play-cli` 回归契约。

## 1. 开源方案调研与技术取舍

| 参考方案 | 借鉴的核心机制 | 放弃的原因 |
| --- | --- | --- |
| **OpenAI SkyDive / Freefall** (`walidboulanouar/freefall`) | `ChangeGate` 96×60 灰度缩略图 MAD 门控、`FrameRing` 环形帧缓冲、重复动作/停滞检测（`StallGuard`）、代码层强制安全拦截 | macOS 桌面权限框架、语音流、持续高帧率视频推流（带宽与费用不适配 1GB 云机） |
| **GameLab `play-cli` v2.0** | Tier-0 编译技能缓存（命中零 VLM）、六时钟性能遥测（`capture/gate/vlm/act/verify/total`）、统一 `play-evidence/v1` 协同演进契约 | 引擎内部 DOM/节点注入（云手机为黑盒 APK，仅用 ADB + 像素） |
| **Qwen3-VL / Open-AutoGLM / Set-of-Mark** | 原生 `[0, 999]` 归一化空间定位、双帧运动感知（同时识别静态物品与白手套方向）、非遮挡 100 单位坐标尺 + Set-of-Mark 亮格标签 | 本地部署 2B–8B VLM（实测仅 256M 的 `SmolVLM` 就占 347 MiB RSS / 8.8s 且棋盘识别失败） |
| **MaaFramework** | 极低开销纯本地 CV（NCC/MAD 格子比对、局部区域变化校验），在已知棋盘上实现零 VLM 连续合成 | 按单款游戏硬编码坐标与模板素材 |

## 2. 五层极简纯 Node.js 24 架构（零 Python / OpenCV / llama.cpp 热路径）

全部热路径模块位于 [`sky/`](../sky/)，零第三方运行时依赖：

- **Layer 0 · 极速采帧与门控（[`sky/phone.mjs`](../sky/phone.mjs)、[`sky/pixels.mjs`](../sky/pixels.mjs)、[`sky/gate.mjs`](../sky/gate.mjs)）**
  - 合并 Android 锁屏/亮屏/空闲/前台窗口探针为单次 ADB Shell；记录自身 `mLastUserActivityTime` 实现人工接管实时中断，彻底取消 68.5s 盲等。
  - 实测 WireGuard 下 `screencap -p`（490–1000ms）比原始 3.68MB RGBA（4775ms）快 4.7 倍，解码时即地 2× 降采样为 `360×640`（0.69 MiB/帧）并立即清零原缓冲，`FrameRing(2)` 常驻像素内存仅 1.38 MiB。
  - 纯 Node 96×60 `ChangeGate` + 64 位 `dHash` 耗时 `< 0.1 ms`，过滤 30%–50% 冗余帧。
- **Layer 1 · 代码层硬安全门禁（[`sky/phone.mjs`](../sky/phone.mjs)、[`sky/vlm.mjs`](../sky/vlm.mjs)）**
  - 固定 WireGuard 路由、Android ID SHA-256、白名单游戏包名、敏感窗口黑名单（支付/计费/登录/权限/WebView）、09:07–09:27 晨检避让及 `pause` 暂停文件。
  - 代码层硬拦截一切 `risk != safe`、充值/购钻/看广告/账号密码意图与低置信度输出；严格沿用 `/var/lib/gamerader-qwen-hk/qwen-budget.sqlite` 预留与结算账本，异常时保守结算绝不死锁。
- **Layer 2 · 零 VLM 加速与经验记忆（[`sky/memory.mjs`](../sky/memory.mjs)、[`sky/pixels.mjs`](../sky/pixels.mjs)）**
  - **Tier-0 技能编译**：验证通过的剧情/弹窗/入口点击按 `dHash` 编译缓存，再次命中直接 0 VLM、0 元执行；一旦校验失败立即作废。
  - **Tier-0 反向拖动自愈（`reverse_drag_reflex`）**：拖动无变化时自动反方向重试（如解锁态拖向蛛网/布盖锁定态），0 VLM 消耗。
  - **Tier-1 跨游戏高艳度开放棋盘配对器**：在任意已验证棋盘上纯 Node 扫描同类高饱和度/高对比度解锁物品（自动过滤锁板/纸箱/空砖，`< 1.5 ms`、**0 VLM / 0.00 元 / ~3.0 秒/步**），支持连续多步链式合成，耗尽后自动交棒 VLM。
  - 同步记录游戏阶段、验证通过的网格、已发现活动/倒计时及里程碑。
- **Layer 3 · 按需多模态视觉定位与 Chain-of-Ground（[`sky/vlm.mjs`](../sky/vlm.mjs)、[`sky/pixels.mjs`](../sky/pixels.mjs)）**
  - 仅在缓存与 Tier-1 未命中、引导/弹窗变化或自愈重规划时调用香港 `qwen3-vl-plus`（约 0.01 元/次）。
  - **双模聚光灯 + 运动区 2× 聚焦放大（v2.2–v2.6）**：纯 Node 自动检测暗遮罩聚光灯（如 Tasty Travels）与亮白光晕聚光灯（如 Foodstars），将局部高亮区域无损双线性放大至 `~440px` 并附加 **ViT 清晰 2× 粗体坐标尺**。
  - **新游戏原生子图坐标反算（`coord_space: "zoom"`）**：对尚未习得网格的新游戏或棋盘外顶部/底部 UI 按钮，放大图自带原生 `1..9` 刻度，由 Node 精确线性反算回全屏坐标，将坐标漂移缩小 **2.6×**。
  - **已验棋盘单字母角标直选（`A..P`）**：对已验网格内部占用格贴上 `<2%` 面积的 2× 粗体字母角标，彻底消除细字误读，并支持 JSON 前置 `observation`/`match_check` 视觉推理链。
  - **3 帧背景一致性指针追踪**：不依赖颜色识别任意移动白手/绿箭头，区分滑动与脉冲指向目标，且绝不泄露手掌偏移坐标。
- **Layer 4 · 真实执行回执、双帧视觉校验与 `play-cli` 协同（[`sky/verify.mjs`](../sky/verify.mjs)、[`sky/telemetry.mjs`](../sky/telemetry.mjs)、[`play.mjs`](../play.mjs)）**
  - 绝不以 ADB 返回码 0 当作成功：每次操作后快速双帧独立校验（支持多帧最小差抗循环白手干扰、同色系 Lv.1→Lv.2 升级、安静开放棋盘微变合并及生成器局部出货），失败自动生成纠错反馈。
  - 异常恢复：遇到白屏/黑屏卡死进程（如云手机 GPU 异常），自动 `am force-stop` 冷重启一次，仍白屏则零 VLM 消耗进入 6 小时自适应冷却并轮转其他游戏。
  - 留存真实云手机操作前后 `360×640` 截图，支持 3D 高纹理画面自动压缩内联回传，通过 `node play.mjs sky -` 输出 `play-evidence/v1` 与 GameLab `play-cli` 协同回归。

## 3. 香港低配实机实测性能与成效数据（2026-12-16，v2.10）

测试环境：阿里云香港 ECS（2 vCPU x64 AVX2、895 MiB 总内存、无 GPU）+ 无影云手机（720×1280，WireGuard 私网 ADB）+ 百炼香港 `qwen3-vl-plus`。

| 指标 | 旧架构（SmolLM2 + OpenCV/Tesseract + 像素锁） | SkyEngine v2.10 实测数据（香港实机，31 轮累计） |
| --- | --- | --- |
| 空闲常驻内存（Idle RSS） | ~180–260 MiB（含 Python/OpenCV/llama） | **58.2 – 58.7 MiB** |
| 峰值内存（Peak RSS） | 347 MiB（SmolVLM）/ 389 MiB data | **120.2 – 132.0 MiB**（系统常驻剩余可用 **439 – 517 MiB**） |
| 单轮 CPU 耗时 / 平均占用 | 高负载多进程（25s+ 连续抓图+双 OCR） | **1,979 ms / 轮**（单步仅 **~660 ms CPU**，占墙钟 **~6–8%**） |
| 单次截图耗时 | 853 ms + 68.5s 启动盲等 | **551 – 1,216 ms**（Tasty 仅 **551–1,090 ms**，完全消除 68.5s 盲等） |
| 纯本地视觉管道（Gate+dHash+Zoom+扫描+校验） | 秒级多子进程 | **`< 8 ms`**（`gate+dHash=0.06ms`，`localScan=0.90ms`，`verifyDrag=0.21ms`，`zoomCrop+ptr=7.2ms`） |
| 单步端到端耗时 | 15 分钟仅能尝试 1 步 | 全量平均 **7.99 秒 / 步**；**Tier-1 零 VLM 开放棋盘仅 3.00 – 3.39 秒 / 步** |
| 大模型节省率与费用 | 无法驱动有效操作 | 累计 93 步中 **Tier-0 命中 24 次 + Tier-1 命中 6 次（节省 32.3% VLM 调用）**；累计花费 **0.63 元**，**均摊 0.0071 元 / 真实动作**；**开放棋盘 Tier-1 连续合成 0.00 元 / 步** |
| Tasty Travels 实机进度 | 31 轮 **0 次发送 / 0 次成功** | **通关全部新手引导进入 `active_play` 开放棋盘**！累计 **10 次官方验证合成 + 首次顾客订单提交 + Tier-1 零 VLM 连续 3 步合成链（红茶→冰茶→橙汁 Lv.3，9.65s / 0.00 元）** |
| Foodstars 跨游戏泛化 | 22 轮全被 `paid-guard` 误拦截 | 零专属硬编码 **通关引导进入 `active_play` 开放棋盘**！累计 **14 次确认动作、3 次验证合成**，单轮最高 **5/6（83.3%）**，自主解锁 Lv.4 `Loaded Veggie Basket` 生成器并产出合成 |
| Gossip Harbor 异常自愈 | 23 轮永久锁死 `review` | 自动识别纯白卡死画面 → 冷重启复测 → **0 VLM / 0 元** 标记 `app_blank` 并进入 6 小时冷却平滑轮转 |

## 4. 常用命令

```sh
# 本地运行 SkyEngine 单元测试与微基准
node --test test/sky-engine.test.mjs

# 查看香港实机运行状态并导出 play-cli 协同报告
ssh -T -F ~/.ssh/gamerader-hk/config gamerader-hk status | node play.mjs sky -
```
