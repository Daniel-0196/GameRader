# 把云端观察接入 play-cli 回归

在授权的测试环境里用 play-cli 复现问题。在云服务器上检查真实画面能否识别活动。两边使用同一份步骤结果格式 `play-evidence/v1`，各自计算成功、部分完成、失败、阻断、未知和跳过的次数。实机首屏只能验证观察能力，无法证明合成、交单或导航已经成功。

## 先记录，再复测

1. 在测试项目中选一个可重复的初始状态。保留相同目标、动作参数、断言和快照。首次用 `play-cli verify` 生成 `acceptance-report.json`。若已有报告，直接转换即可。复测时更换独立输出目录。
2. 在验收报告所在的受控环境中运行下方第一条命令。第二条在云服务器执行，把 `RADAR_DATA` 指向服务使用的目录，商店地区与服务配置保持一致。第三条只需要两份脱敏结果，放到同一受控环境后即可运行。示例日期可替换，省略时取北京时间当天。

```sh
node play.mjs lab before/acceptance-report.json > lab-before.json
RADAR_DATA=/var/lib/game-radar node play.mjs radar 2026-12-14 > cloud.json
node play.mjs review lab-before.json cloud.json
```

3. `review` 把需要补证的意图列入复核清单。若有 `observe`，先核对云手机是否可用、是否暂停、是否能识别活动，再用测试项目的 `uiSnapshot` 检查同类界面是否可读。若有 `mergeBestPair`，在同一测试快照下复查每次拖动是否生效。未知操作计入 `unclassified`，原始证据仅在原环境查看。
4. 更新识别或策略后复测，以相同的命令转换新报告。对比同一来源的两次结果。云端可用两天相同游戏集合的导出结果作对照，活动内容每天不同，日期间差异只能提示复查。

```sh
node play.mjs lab after/acceptance-report.json > lab-after.json
node play.mjs compare lab-before.json lab-after.json
```

`compare` 按位置检查每一步。若第一步从确认成功退化成部分完成，即使第二步同时修复、总成功数没变，仍会标记回归。新增失败或阻断、整体结论变差也会触发回归。退出码 0 表示没有触发这些规则，1 表示出现回归，2 表示文件无效、来源不同、序列不一致或无可比意图。结果中不会保留目标名称和参数，操作者仍需核实场景相同。全程不自动运行游戏、不写入团队技能库、不联网。

## 证据规则

| 意图 | 确认条件 |
| --- | --- |
| observe | 测试端有成功的语义界面探针，或云端已有通过识别校验的实机活动记录 |
| dismissPopups | 已执行关闭且确认解除遮挡 |
| routeTo | 最后一步实际落点匹配目标 |
| mergeBestPair | 请求数量、执行数量、确认数量一致，且每次合成都有成功证据 |
| tapGenerator | 实际生成数量至少达到请求数量 |
| submitReadyOrder | 交单成功，交单后棋盘可读且原订单已消失 |

兼容 v1 验收报告中的结构化步骤与默认原语名。只有坐标点击、截图、文本描述或总体 PASS 时，缺少证据的动作不会计为成功。涉及登录、充值等目标会标为阻断。仅有商店数据时，云端输出 `INCONCLUSIVE` 和空步骤。暂停或识别不明确也不计入成功。服务会继续按原计划采集，回归程序只读数据库。

原始报告、图片、账号、目标路径、动作参数、日志和数据库均留在原环境。脱敏输出只包含固定枚举、游戏代号、步骤序号及统计数。将导出文件存放在仓库外，避免误提交。复核结果只能指导人工选择下一轮测试，模型输出和活动文本不能生成执行指令。

## 长程自主游玩复盘

```sh
node play.mjs coach autonomous-play-report.json
node play.mjs lab autonomous-play-report.json > run.json
node play.mjs coach run.json
node play.mjs review run.json cloud.json
```

使用完整的 `trace`，不重复计入近期步骤。最多支持 2000 步、8 MiB 的文件。缺失步骤、乱序和截断报告会被拒绝。原始和脱敏报告可生成相同的复测清单。只有相同模式且逐步意图对齐的记录适合用 `compare` 回归。

- `verdict` 记录总体达标情况。达到目标天数还要核对最终进度。其他未实现独立核对的目标显示为 `INCONCLUSIVE`。
- `framework` 统计执行器返回的状态。`outcomes` 统计独立证据。等待单列，普通等待被跳过。敏感目标或钻石、加速券减少会触发复核，额外阻断计入 `additionalBlocks`。这只标记已有记录，不能拦截游戏中的操作。
- `effects` 只统计主动步骤，每步按天数推进、订单计数增加、棋盘版本增加、界面变化、证据不足的顺序保留一个信号。交单后订单增加或天数前进可确认进度，具体是哪张订单仍需额外核实。
- `priorities` 按失败、阻断与部分完成总次数降序，再按阻断和未知次数排序。格子点击要复核新产出，拖格要同时核对源格消耗和目标格升级，遮挡处理要复核遮挡已解除。建议在相同初始条件下改用有后置断言的原语复测。单凭能量消耗、棋盘版本变化或坐标投递无法确定这些动作成功。

## 单步合成和结果复核

[离线演示](../examples/maa/README.md) 用 MaaFramework 识别内存中的几何棋盘，规划一次合成，重新读取变化后的棋盘，再决定是否继续。正常场景连续完成两次合成，产物错位或被遮挡时第一步就停止。示例不依赖任何游戏素材。

在有明确棋盘信息的测试环境里，每局创建一个 [createMergeStep](../merge-step.mjs) 实例。调用方负责屏幕识别、提供可靠的时间序列和执行回执。[测试用例](../test/merge-step.test.mjs) 展示了完整输入。

1. 先检查稳定帧、弹窗、资源、格子状态和合成成本。只有明确免费且恰有一对同链同级的可合并物品时，`plan(frame)` 才返回该帧的编号和源格、目标格索引。索引从 0 开始，按行排列。空值表示停止。
2. 一次只允许一个未核实动作。五秒内把带有投递结果的原计划和新观测交给 `verify(receipt, after)`。核实源格已空、目标升一级、资源和其他格子没变。复核失败即丢弃计划。下一次操作必须重新观测。
3. 返回的单步结果按 `mergeBestPair` 结构组织。模拟器结果只能作为测试数据，不能写入真实活动日报或充当实机通过记录。

[MaaFramework](https://github.com/MaaXYZ/MaaFramework) 提供模板匹配等识别能力。[mergebot](https://github.com/cheadrian/mergebot) 的实现面向 Merge Boss，[未解决问题](https://github.com/cheadrian/mergebot/issues) 包括棋盘定位和体力判断。二者均不能直接提供目标三款游戏的格子属性、升级关系或支付状态。

实机诊断 `ops/private-check.mjs` 在香港本机运行两种英文 OCR 布局，只输出一致的预设标签。`unknown` 代表无可靠提示，`hold` 代表需要复核，不能据此判断账号被封。所有标签都不能直接触发输入。发现登录、支付、验证或账号限制时停止，保留已采集的公开活动。不得将截图、原始 OCR、账号信息或设备密钥放进复盘文件。

## 人工核对云手机

Yumtopia 的首段厨房引导可以在现有私网环境中用 `ops/kitchen-check.mjs` 单独核对。先让游戏停在引导页。脚本仅观察当前前台，不会启动游戏或触发触摸。它只接受 720 × 1280 画面，逐帧核对剧情对白、对话框布局、头像边框、按钮色块和两次全屏文字识别。连续两帧符合要求才返回 `observed`。误识别和漏检仍有可能，这个结果不能证明已进入厨房。

单步流程测试通过模拟回执检查人工接管、画面变化、超时和重复执行。设备默认没有操作接口，晨检不会发出触摸。`changed-unverified` 表示原来的提示可能已经消失，目标界面仍待验证。

把手工核对的安装信息存到仓库外的 `observations.json`，运行 `node play.mjs device observations.json`。以下是示例数据。

```json
{"day":"2026-12-14","apps":[{"game":"yumtopia","version":"1.2.3","installer":"com.android.vending","stage":"tutorial"}]}
```

日期须为有效的 `YYYY-MM-DD`，每款游戏最多一行。版本号由数字和点组成，安装来源仅接受 `com.android.vending`。未知值填 `null`。缺少任一项时，阶段只能填 `untested` 或 `unavailable`。两项齐全时，还可以填 `loading`、`resources`（等待下载额外资源）、`consent`、`login`、`intro`（开场剧情，尚未核实交互）、`tutorial`、`home`、`events`。

安装后若系统提示 `unable to resolve Intent`，先检查桌面图标对应的入口。某些应用没有声明 DEFAULT，按包名直接启动会失败。巡检改为向 Android 查询指定包唯一的 MAIN/LAUNCHER 组件，核实包名后显式启动。若有多个入口或没有收到启动回执，巡检会在截图前停止。

清单列出五款游戏，漏填的按未测试处理。`verifiedInstalls` 只统计人工记录中版本和 Play 来源齐全的应用。`nextCheck` 提示下一项人工检查，Royal Match 和 MONOPOLY GO! 始终为 `publicOnly`。命令离线运行，不访问设备或数据库，不生成实机截图证据或已完成的游戏步骤。

## 香港服务器前台观察与 GameLab 复测

`ops/agent.mjs` 默认只看前台。每轮验证私网、设备、空闲、解锁和前台游戏，再由服务器离线识别画面。Yumtopia 使用已校验的引导录像、资源栏模板和提示框 OCR。Flambé 和 Seaside Escape 只输出两帧一致的通用提示类别。两种模式都不调用模型、不发消息、不点击游戏内界面。

### 四款轮转

仅在设备操作者明确启用 `ops/focus.mjs activate-four` 后，`watch` 才能切换绯闻港口、Tasty Travels、Travel Town 和 Foodstars。该模式会替代本观察任务的默认前台名单。启用后的前四小时内每款允许申请一次免费安装。已预留的次数在停止、重启和再次启用后均保留。操作中断也不自动补点。需要暂停时使用现有暂停文件，停用轮转用 `ops/focus.mjs pause-four`。

1. 每轮先检查应用版本、启用状态和安装来源。空闲不足一分钟或手机状态不明就暂停。空间不足 4096 MiB 时不提交新安装。
2. 只打开固定包名的 Google Play 详情页。等待 63 秒再核对来源和空间，连续识别两次同一个免费安装按钮。系统对话框、多个独立安装入口、登录、协议、订阅与付费提示都会阻止点击。
3. `submitted` 只说明安装请求已发出。`verify-install` 仍在等待 Android 确认。只有清单内 `playInstalled=true` 且存在版本号时才计入安装成功。商店下载提示只用于诊断。
4. 每轮最多向一款游戏提交安装。详情页无安装按钮时暂停，只有两次核验均明确提示设备不兼容时，才在本次启用期间将其列入 `focus.unsupported` 并跳过。进入观察阶段后优先选择从未观察过的游戏，再按最近一次观察时间从早到晚轮换。每次启动都按包名重新确认前台。敏感提示出现后暂停该款，保留分类等待人工复核。不导出截图、识别原文或玩家信息。
5. `coverage` 中的 `withFrame` 统计取到画面的轮数。`stable` 只统计连续两帧提示一致的轮数。两次 OCR 对同一画面的拦截结果一致，也不能证明某项协议已经弹出、账户异常或游戏内活动已经解锁。

在本地可用 `node ops/four-panel.mjs status.json store.json /absolute/four.html` 汇总脱敏状态和 `node ops/four-store.mjs` 取得的美区商店公开资料。面板是生成时的快照，公开活动与实机观察分别统计。

### 从服务器模型回执生成复测项

[香港自主模式](four.md) 独立记录 `pilot.games`。执行下方的 `play.mjs focus` 时，若授权范围、安装来源、回执结构和时间都通过检查，且有比常规观察更新的画面，会额外生成 `pilotCases`。每款最多列一条。未取得新画面、技术异常或计数损坏的记录会跳过。

| 画面线索 | 在 GameLab 复测的能力 | 需要的新增证据 |
| --- | --- | --- |
| 拦截、协议、登录、待复核 | `uiSnapshot` | 遮挡期间不能向底层操作，也不能把旧的画面当成新证据 |
| 明确的引导合成 | `mergeBestPair` | 两格物品变化、目标升级以及资源差值 |
| 其他可用画面 | `uiSnapshot` | 动画前后的提示、目标位置和窗口是否一致 |

`labPrimitiveEvidence` 只表示已有报告覆盖了什么。新增场景的 `checkStatus` 保持 `pending`，需要在相同初始状态下独立验收。输出中的 `executed` 和 `modelCalls` 指本次离线转换，云端实际动作看 `pilot.games[].submitted`。复测清单不带屏幕原文、动作坐标或操作权限。

### 部署验收

在独立非 root 服务账号下使用经过核对的 Git 版本。使用 Node 24、系统 Tesseract 英文数据和与 `src` 同级的 `venv`，依赖见 [回放说明](../replay/README.md)。数据目录下应已有私有 `recording` 目录和四段已审核的 MP4。回放校验文件哈希，把临时副本放在独立的私有目录，结束时清理。回放结束后检查 `matchesBaseline`，只把其中的数字用于离线验收。

以下以 Ubuntu 主机、固定服务账号为例。将 `base` 设为已验证的源码及虚拟环境所在目录。交由管理员在已经登录的 Shell 执行，应用在降权后才开始运行。通过管道仅传递私网所需的配置，后续每轮只读独立副本。修改设备或游戏范围后需单独核对，原配置不会自动覆盖。

```bash
set -o pipefail
base=/path/to/reviewed-release
observer=(/usr/bin/env -C /var/lib/private/game-radar /usr/sbin/runuser -u game-radar -- /opt/game-radar/runtime/bin/node "$base/src/ops/agent.mjs")
sudo -n "${observer[@]}" status
sudo -n "${observer[@]}" replay
sudo -n grep -E '^RADAR_(PHONE_TRANSPORT|PRIVATE_WINDOW|SCREEN_BACKEND|SCREEN_GAMES|DEVICE_SHA256)=' /etc/game-radar.env | sudo -n "${observer[@]}" enroll
sudo -n "${observer[@]}" watch
sudo -n "${observer[@]}" status
```

`status` 的 `windowOpen` 只表示时段和暂停状态允许尝试，`enrolled` 只表示已验证观察配置。`previous` 的 `reserved-unknown` 表示旧的手势已预留而结果未知，不能补写成功、重放或继续后续动作。识别时 `screen-guard` 表示全屏文字触发拦截，`energy-hint` 表示识别到体力相关提示。两者都不能证明发生了扣费。

日报查询以只读事务汇总北京时间当天的记录。若 Linux 上 SQLite 无法打开隔离目录中的库，程序尝试在本机 `/dev/shm` 私有临时目录中核对主库及 WAL。每个文件上限 16 MiB，复制前后检测到写入或校验失败时放弃，结束时清理副本。只输出计数和发送状态。`daily.unavailable` 表示没有查询结果，日报服务可能仍正常。

### 独立定时运行

首测确认正确后可使用下面的临时系统定时器。它在 SSH 断开后继续工作，服务器重启后需要重新启动。先检查同名任务，避免多开。源码和虚拟环境必须在任务期间保持可读且版本固定。每轮最长 120 秒。北京时间 09:07 到 09:27 让出设备，避免与日报晨检重叠。

```bash
sudo -n systemd-run --unit=gr-observer --on-active=3s --on-unit-active=15min --timer-property=AccuracySec=1s -p RuntimeMaxSec=120s -p LimitCORE=0 -p UMask=0077 "${observer[@]}" watch
systemctl list-timers gr-observer.timer --no-pager
sudo -n "${observer[@]}" status
```

停用时执行 `sudo -n systemctl stop gr-observer.timer`，等在途观察结束。需要人工接管时先使用日报服务的 `pause` 机制并确认请求已结束。观察任务同时识别数据目录中的 `pause`、`recording/pause` 和 `observer/pause`。设备空闲检测无法确认是否有人仅观看无影画面。

### 对照历史验收

`observer/` 保存最近 96 次的脱敏结果，不保留截图和 OCR 原文。队列按连续相同提示合并。暂停和前台不明的记录计入跳过次数。只把队列 JSON 带到本地验收环境，不要复制设备配置或录屏。

```bash
# 香港服务器
sudo -n "${observer[@]}" queue
# 在本地用上面的 JSON 保存为 queue.json 后，与已有的 play-cli 验收对照
node play.mjs lab acceptance-report.json > lab.json
node play.mjs triage lab.json queue.json
# 只拿到状态摘要时，每款最多取最后一次有画面的读数
node play.mjs focus lab.json status.json
```

`segments` 统计不同提示段，`blocked` 统计其中无法确认的段数。复测项只使用 `uiSnapshot`、`mergeBestPair`、`tapGenerator`、`routeTo`。其中 `labEvidence` 的 `missing` 表示该报告未覆盖对应原语，`review` 表示需复核，`confirmed` 只代表该 GameLab 报告中的同名原语已通过。队列不包含坐标、技能参数或触屏指令。云手机观察不能证明任何一次动作已完成，也不会写回团队技能库或改动日报。

`focus` 只读取已验证安装的四款游戏各自最近一条记录，跳过前台不明和未取得画面的记录。`labPrimitiveEvidence` 标注已有验收对通用原语的覆盖。`labCheck` 列出有待单独验证的行为，例如弹窗遮挡期间不得向底层发送操作。已有截图验收不能证明新场景通过，故 `checkStatus` 保持 `pending`。

### 连续观察与失败复查

单轮 `watch` 和 `status` 都返回 `plan`。最近的记录按时间顺序参与判断，最多读取 96 条。相同游戏连续触发拦截时，`reviewGuard` 和 `verifyOverlayBlocksInput` 提醒在 GameLab 验证遮挡时不会误触。两次记录相隔超过 25 分钟中断连续计数。超过 35 分钟无新记录要检查定时器，连续至少 45 分钟看到同一种提示则标记停滞。这里只比较提示类别，不能据此认定整个画面没有变化。

`last.guard` 可分别列出 Tesseract 两种识别布局的首个拦截类别及是否一致。支付、协议、账号、链接、疑似编号、货币符号和识别异常都按拦截处理。单个符号有可能被误读，即使另一种布局没有检出，也不自动放行。不记录游戏文本、账号、金额或图片。新判断不会解除旧的动作预留。

### 原机器人投递异常

新版日报服务将失败分类记录到 `delivery_issue`。网络、超时、回执格式、HTTP 和飞书错误码分别保留，旧记录无法反推具体原因。单独升级观察程序不影响原日报进程。无论何种错误，均不自动重复发消息。

仅在人工核对指定群当日确实缺失卡片后，运营人员可在原日报服务受控环境运行 `node ops/recover-daily.mjs --confirmed-missing YYYY-MM-DD`。只接受北京时间当天 10 点以后、美区 5 个商店来源有效、3 个屏幕来源全部无有效数据且原发送结果为 `uncertain` 的情况。仅发送公开商店活动及链接，签名和目的地来自原服务。执行前先在 SQLite 预留一次补发，进程中断或回执冲突也不会重复发送。不得将该命令加入自动任务，不得把飞书配置交给观察程序。

## 连续动作复核

`node play.mjs cadence autonomous-play-report.json` 在本地按顺序扫描原始轨迹。也可以为每局创建一次 `createPaceMonitor()`，每个动作结束后传入该步。返回值非空且 `alert === last` 时提示一次重新观察。继续输入同一段的记录会更新持续时长。不会生成点击指令。

- 至少三次等待累计达到 30 秒，提示重新观察当前界面。连续 12 次在同一格收到部分完成回执，提示复查格子状态和生产条件。阈值来自早期回放，仍需在不同游戏中检验。
- 两种情况都要求界面、窗口、棋盘版本、天数和订单计数没有变化。缺少基准、步骤断开、目标改变、存在资源变化或风险提示会从头计数。资源差值为 null 只表示未知，不能证明免费。
- `atMs` 和 `durationMs` 是该段步骤耗时之和，二者的差代表还有多久才结束这段记录。正常冷却也可能触发，不能把这段时间全部视为可以节省。
- 如果最后一条是与失败报告一致的规划器停止标记，`termination` 单列原因，`total` 只统计实际记录的动作和等待。未执行的提议不会被算入点击。

### 复核实机拖动结果

如果 Tasty Travels 的引导拖动已有发送回执，且后续至少两帧都显示源格清空和目标图案变化，`play.mjs focus` 会把 `sourceClearTargetChanged` 放进待复测项。即使新画面的正文还无法识别，也可以在 GameLab 核验 `mergeBestPair`。如果新画面有消费、账号或其他拦截，先复核遮挡。复测清单不带出格子坐标和截图。

验收时应核对源格是否消耗、目标是否属于同一合成链且等级增加、体力和付费资源是否发生变化。云手机的视觉判断只能作为复测线索。只有独立的 GameLab 证据满足语义断言，才记录为该环境的能力通过。

## 在同一段云手机引导上比较视觉判断

在已配置专用 SSH 别名的本机，用既有的 GameLab 脱敏验收报告和最新实机状态生成统计。只读命令允许从管道读取最多 2 MiB 的状态。不要先把原始状态重定向到文件，也不要用 tee 记录它。

```sh
node play.mjs lab /path/to/acceptance-report.json > /path/to/lab.json
ssh your-observer-alias status | node play.mjs vision /path/to/lab.json -
```

- `completed` 统计已拿到模型回执的样本，保留等待、暂缓、无效回答等结果。遮挡和未决费用单列于 `stages`，不会算作已评分样本。费用使用人民币微元，与原账本一致。
- `paired` 只统计同一行内同时具有千问和本地手势识别结果的样本。`distinctDirectedPairs` 是不同有向格子对的数量，同一教学重复出现只能算一种方向题。两边的耗时都是本机测得的墙钟时间。
- `lab` 仅引用另一环境中已有的语义验收。没有视觉回执时核对 `uiSnapshot`，有视觉回执后核对 `mergeBestPair`。不据此给香港手机记动作。接口不输出图像、模型回复原文、位置、时间戳或可运行指令。
- 当前仅将香港 Qwen3-VL-Plus 与本机的手势算法做同图对照。详见[视觉评测](visual.md)。涉及账号、消耗或不明页面时，原有保护照常生效。

## 区分游戏引导、模型建议与操作结果

用原本的受限状态管道把香港观察结果接给 `node play.mjs feedback lab-before.json -`。不把状态保存到文件。第一项输入是 `lab` 命令已转换的脱敏证据。该命令没有设备控制功能。

`events` 统计设备最近 96 条记录中属于 Tasty Travels 的事件数。手势指独立识别到的游戏示范。提议、核对失败、设备接收、操作后两格变化各记各的。不同事件的留存时间可能不同，不能直接相除作为成功率。`expired` 只计支持该字段的回执。

`latest` 从当前百炼场景回执沿相同的棋盘、手势、决策时间逐项核对。出现 `frame-mismatch` 表示发送前全部 12 次比对都未通过且没有预留输入。`fixed` 记录其中固定区域一致的次数。每帧可以有多个区域不同。`cells-changed` 要求提交后重新检查原来的两个格子。物品升级和引导通关仍需其他证据。

`lab` 单列 play-cli 在独立环境中做过的同类测试。该测试通过也不能计入云手机的操作结果。算法来源和区别见 [Freefall 参考说明](freefall.md)。
