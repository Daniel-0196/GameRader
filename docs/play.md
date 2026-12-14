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

## 人工核对云手机

把手工核对的安装信息存到仓库外的 `observations.json`，运行 `node play.mjs device observations.json`。以下是示例数据。

```json
{"day":"2026-12-14","apps":[{"game":"yumtopia","version":"1.2.3","installer":"com.android.vending","stage":"tutorial"}]}
```

日期须为有效的 `YYYY-MM-DD`，每款游戏最多一行。版本号由数字和点组成，安装来源仅接受 `com.android.vending`。未知值填 `null`。缺少任一项时，阶段只能填 `untested` 或 `unavailable`。两项齐全时，还可以填 `loading`、`resources`（等待下载额外资源）、`consent`、`login`、`intro`（开场剧情，尚未核实交互）、`tutorial`、`home`、`events`。

安装后若系统提示 `unable to resolve Intent`，先检查桌面图标对应的入口。某些应用没有声明 DEFAULT，按包名直接启动会失败。巡检改为向 Android 查询指定包唯一的 MAIN/LAUNCHER 组件，核实包名后显式启动。若有多个入口或没有收到启动回执，巡检会在截图前停止。

清单列出五款游戏，漏填的按未测试处理。`verifiedInstalls` 只统计人工记录中版本和 Play 来源齐全的应用。`nextCheck` 提示下一项人工检查，Royal Match 和 MONOPOLY GO! 始终为 `publicOnly`。命令离线运行，不访问设备或数据库，不生成实机截图证据或已完成的游戏步骤。
