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
  - **Tier-1 通用棋盘匹配器**：根据 VLM 自动学到的任意行列网格，纯 Node 扫描同类高相似亮格（`< 0.5 ms`、0 VLM）。
  - 同步记录游戏阶段、验证通过的网格、已发现活动/倒计时及里程碑。
- **Layer 3 · 按需多模态视觉定位（[`sky/vlm.mjs`](../sky/vlm.mjs)）**
  - 仅在缓存未命中、引导/弹窗变化或自愈重规划时调用香港 `qwen3-vl-plus`（单次 ~1.4–2.4s，约 0.01 元）。
  - 自动在副本上叠加非遮挡 1..9 坐标尺与亮格 Set-of-Mark 青色编号，将跨游戏落点精度收敛至格中心级别；检测到局部手势动画时自动发送前后双帧。
- **Layer 4 · 真实执行回执、双帧视觉校验与 `play-cli` 协同（[`sky/verify.mjs`](../sky/verify.mjs)、[`sky/telemetry.mjs`](../sky/telemetry.mjs)、[`play.mjs`](../play.mjs)）**
  - 绝不以 ADB 返回码 0 当作成功：每次操作后取两次稳定帧（间隔 600ms），独立核验源格清空、目标格变化、生成器局部出货或场景切换，失败自动生成纠错反馈。
  - 异常恢复：遇到白屏/黑屏卡死进程（如云手机 GPU 异常），自动 `am force-stop` 冷重启一次，仍白屏则零 VLM 消耗记录阻塞并轮转其他游戏。
  - 留存真实云手机操作前后 `360×640` 截图，通过 `node play.mjs sky -` 输出 `play-evidence/v1` 与 GameLab `play-cli` 协同回归。

## 3. 香港低配实机实测性能与成效数据（2026-12-16）

测试环境：阿里云香港 ECS（2 vCPU x64 AVX2、895 MiB 总内存、无 GPU）+ 无影云手机（720×1280，WireGuard 私网 ADB）+ 百炼香港 `qwen3-vl-plus`。

| 指标 | 旧架构（SmolLM2 + OpenCV/Tesseract + 像素锁） | SkyEngine 实测数据（香港实机） |
| --- | --- | --- |
| 空闲常驻内存（Idle RSS） | ~180–260 MiB（含 Python/OpenCV/llama） | **58.2 – 58.4 MiB** |
| 峰值内存（Peak RSS） | 347 MiB（SmolVLM）/ 389 MiB data | **92.1 – 126.7 MiB**（系统剩余可用 **450–476 MiB**） |
| 单轮 CPU 耗时 / 平均占用 | 高负载多进程（25s+ 连续抓图+双 OCR） | **379 – 2,936 ms / 轮**（占总墙钟 **~6.4%**） |
| 单次截图耗时 | 853 ms（中位）+ 68.5s 启动盲等 | **471 – 753 ms**（平均 643–753 ms，无 68.5s 盲等） |
| 纯本地视觉管道（Gate+dHash+扫描+校验） | 秒级多子进程 | **`< 1 ms`**（实测 `gate+dHash=0.05ms`，`localScan=0.22ms`，`verifyDrag=0.20ms`） |
| 单步平均端到端耗时（含采帧+推理+执行+双帧校验） | 15 分钟仅能尝试 1 步 | **6.57 秒 / 步**（Tier-0 命中仅 **5.05 – 5.50 秒**） |
| 模型费用（百炼香港 `qwen3-vl-plus`） | 无法驱动有效操作 | **0.0086 元 / 真实动作**（累计 10 轮 21 次真实动作总计仅 **0.18 元**，Tier-0 节省 **25%** VLM 调用） |
| Tasty Travels 首次及连续有效合成 | 31 轮 **0 次发送 / 0 次成功** | 首轮即完成 **2 次真实有效合成**；累计完成 **4 次真实有效合成 + 1 次生成器点击出货**（均经真实 ADB 回执 + 操作前后实拍双证确认） |
| Foodstars 跨游戏泛化 | 22 轮全被 `paid-guard` 误拦截 | 首轮零定制代码 **6 步成功 5 步（83.3%）**：点击 Play → 跳过 3 段剧情（含 2 次 Tier-0 零 VLM 命中）→ 角色选择进入游戏 |
| Gossip Harbor 异常自愈 | 23 轮永久锁死 `review` | 自动识别纯白卡死画面 → 冷重启复测 → 0 VLM / 0 元标记 `app_blank` 并平滑轮转 |

## 4. 常用命令

```sh
# 本地运行 SkyEngine 单元测试与微基准
node --test test/sky-engine.test.mjs

# 查看香港实机运行状态并导出 play-cli 协同报告
ssh -T -F ~/.ssh/gamerader-hk/config gamerader-hk status | node play.mjs sky -
```
