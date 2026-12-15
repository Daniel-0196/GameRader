# GameRadar 竞品活动日报

服务运行在独立 Linux 主机。默认每天观察美区 Google Play 公开活动，保存 SQLite 历史，通过只读网页查询。可选接入飞书群机器人。香港无影云手机接口、服务器离线 OCR 和百炼香港 Qwen3-VL-Plus 需要另行配置。电脑关机不会影响已部署的云服务。

| 游戏 | 代号 | Android 包名 |
|---|---|---|
| Yumtopia | yumtopia | com.merge.foodie.cooking.restaurant |
| Flambé | flambe | com.cola.game |
| Seaside Escape | seaside | com.gamedots.seasideescape |
| Royal Match | royal | com.dreamgames.royalmatch |
| MONOPOLY GO! | monopoly | com.scopely.monopolygo |

## 每日流程

- 北京时间 09:10 读取商店活动，09:30、09:50 仅重试失败的游戏。当日较晚启动会补采一次。如启动时已经超过 10:00 且配置了机器人，采集后会发送当天日报。
- 10:00 起发送当天变化。未配置机器人仅保留看板。发送前写入去重记录，回执不明确或进程中途退出时不自动补发，以免重复打扰群成员。
- 首次可见的活动建立基线。后续与该地区、游戏和来源上一次成功的记录比较。保留标题、简介、原始时间和活动链接。倒计时不推算成绝对日历，倒计时变化可能隐藏延期。
- 商店活动缺失、非预期 HTML、详情归属不符或访问失败会标为待核实。若活动在有效列表中消失，只标记本次未见。商店有地区差异，也可能遗漏付费分组和账号专属玩法。
- 云手机按配置额外记录单屏可见活动。一张截图无法覆盖所有入口，隐藏活动不会被判定为结束。公开来源与云手机分开统计。

## 部署

1. 选一台独立的 Linux 主机，准备 Docker Engine 和 Compose 2.30 或更高版本，通过可信渠道核对 SSH 主机指纹并配置免密 SSH。默认只对主机回环地址发布 8787 端口，无需开通公网看板端口。云手机使用无影官方接口，无需开放公网 ADB。
2. 在代码目录运行 `bash ops/deploy.sh user@host`。脚本检查远程 Docker 环境，只上传运行代码与构建清单，在服务器的 `~/game-radar` 首次生成权限为 0600 的 `.env` 和随机看板密码。已有配置会保留。部署脚本不会创建付费资源。
3. 使用 `ssh -N -L 8787:127.0.0.1:8787 user@host`，在浏览器打开 [只读看板](http://127.0.0.1:8787)。用户名为 `radar`，密码来自服务器的 `RADAR_DASHBOARD_TOKEN`。避免将口令粘贴到聊天、日志或链接。SSH 隧道仅在浏览时需要。
4. 参照 [.env.example](.env.example) 在服务器上填写所需的可选配置。使用不加引号的原始值，并在服务器目录执行下列命令。使用一个实例，保留 Docker 命名卷。命名卷存有 SQLite 历史和推送去重记录，重建容器不会清空卷。

```sh
cd ~/game-radar
docker compose --env-file /dev/null -p game-radar -f compose.yaml up -d --build --wait
docker compose --env-file /dev/null -p game-radar -f compose.yaml exec radar node radar.mjs check
curl --fail http://127.0.0.1:8787/healthz
```

健康检查验证 HTTP 服务。采集结果与时间在看板查看。未启用实机或飞书时，公开采集和查询照常工作。单独使用 `node ops/preflight.mjs` 可在管理员授权的环境中检查当前阿里云身份和香港资源查询权限。该脚本只读，使用标准阿里云环境变量，查询成功不代表有购买权限。该脚本不会打包到服务器。

## 与 GameLab 和 play-cli 联动

[四款二合游戏的实机观察与服务器模型试运行](docs/four.md) 记录云手机安装来源、模型提议、已发送动作及后续画面变化。仅指定的香港设备和定时任务有试运行权限。使用 `node play.mjs focus lab.json status.json` 可将新回执转为 GameLab 的待复测场景。

在已登录的历史看板中选一天，使用页尾的「下载 play-cli 实机观察摘要」导出脱敏 JSON，可与本地验收结果一起复核。也可以直接读取服务器上的 SQLite。仅有商店活动时，导出结果会显示 INCONCLUSIVE。操作建议和回归对比见 [play-cli 联动指南](docs/play.md)。原始报告留在测试环境，云端不会自动获取团队内部数据。

用 [Yumtopia 实机回放](replay/README.md) 检查引导手遮挡、合成对和升级画面。回放页可并列展示 play-cli 的脱敏统计，回放事件不会计入执行成功次数。

[实时画面验证](live/README.md) 支持原速视频管道和单次只读的私网实机验收。只有持续可见的合成对才会进入当前候选。

[离线订单规划](strategy/README.md) 根据已核实的物品、订单、空格和剩余体力计算下一步建议。尚未接入实机订单识别或操作。

### 独立 systemd 部署的日常管理

已按 systemd 方式部署的实例使用 `/opt/game-radar` 作为程序目录，Node.js 位于该目录的 runtime/bin，数据由 systemd 管理。服务监听 127.0.0.1，使用 SSH 隧道查看。配置文件位于 /etc/game-radar.env，仅允许管理员读取。不要把它粘贴到命令助手、群聊或版本库。更改配置后重启服务，观察状态和当天的投递记录。不要同时启动第二个 Compose 实例。

```sh
systemctl is-active game-radar
curl --fail http://127.0.0.1:8787/healthz
cd /opt/game-radar
RADAR_DATA=/var/lib/game-radar ./runtime/bin/node play.mjs radar
```

## 飞书配置

仅设置团队指定的竞品日报群自定义机器人 `RADAR_FEISHU_WEBHOOK`，若开启签名校验，还需设置 `RADAR_FEISHU_SECRET`。可将机器人的关键词设为「竞品活动日报」。使用独立的机器人，不复用发版或玩家反馈群。更换凭据后重建容器。切勿提交真实配置文件。

每天发送一张[飞书消息卡片](https://open.feishu.cn/document/client-docs/bot-v3/add-custom-bot)，按游戏和来源列出活动、变化和排期。点游戏名打开 Google Play 商店，点商店活动标题查看活动原页。云手机画面中的链接不会被转发。消息接近 20 KB 时优先展示变化，其他记录可在服务器查看。

## 云手机配置和人工接管

先在无影控制台手工验证香港设备是否能安装目标游戏，测试账号进度在重启后是否保留。每款游戏分别确认服务条款及自动化授权。使用研究专用账号，人工完成登录、购买与存档恢复。请勿在自动采集设备上保存支付凭据。

- 先核实 [DescribeAndroidInstances](https://help.aliyun.com/zh/ecp/api-eds-aic-2023-09-30-describeandroidinstances)、[RunSyncCommand](https://help.aliyun.com/zh/ecp/api-eds-aic-2023-09-30-runsynccommand)、[CreateScreenshot](https://help.aliyun.com/zh/ecp/api-eds-aic-2023-09-30-createscreenshot) 和 [DescribeTasks](https://help.aliyun.com/zh/ecp/api-eds-aic-2023-09-30-describetasks) 的权限范围。[无影云手机 RAM 说明](https://www.alibabacloud.com/help/en/ecp/api-eds-aic-2023-09-30-ram) 标注服务级授权。若无法在云端限制到单台设备和指定服务器出口 IP，请保持停用。程序中的实例 ID 检查不能限制凭据的权限。不要授予全量访问或开放公网 ADB。
- 仅在满足以上条件后，配置专用身份的 `RADAR_ALI_KEY_ID`、`RADAR_ALI_KEY_SECRET` 和单台设备的 `RADAR_PHONE_ID`。无影截图存到香港默认私有 OSS 桶，应核实访问限制和过期清理策略。应用不在本地数据库留存原图。
- 默认 `RADAR_SCREEN_BACKEND=offline`。启用任何画面识别都需要服务器安装 Tesseract 英文模型，Docker 镜像已包含。先验证[离线识别和敏感界面拦截](docs/offline-ocr.md)。不能确认时停止该次识别，保留商店采集和日报。
- 仅将获准巡检的游戏代号以逗号分隔写入 `RADAR_SCREEN_GAMES`。默认留空。当前可选 yumtopia、flambe、seaside。另两款仅用商店来源，参见 [MONOPOLY GO! 公告](https://www.monopolygo.com/news/36) 和 [Dream Games 条款](https://www.dreamgames.com/en/terms)。
- 每日串行尝试打开已安装的游戏并读取首屏。没有自动过关、领取、支付或绕过验证的行为。未连实机前需验证实例连接状态、前台识别、截图结果格式和模型对游戏身份的判断。
- 在登录、充值等操作前运行以下暂停命令，等在途请求结束后再接手。重启容器会保留暂停标记。系统界面的拦截不能识别全部游戏内部弹窗，模型也只能在收到画面后识别敏感内容。操作完成后先退出敏感页面，再断开云手机并恢复后续巡检。

```sh
docker compose --env-file /dev/null -p game-radar -f compose.yaml exec radar node radar.mjs pause
# 完成人工操作，确认设备上没有敏感画面后再恢复
docker compose --env-file /dev/null -p game-radar -f compose.yaml exec radar node radar.mjs resume
```

## 单机私网巡检

可选的 Linux 原生模式使用 [WireGuard](https://www.wireguard.com/quickstart/) 和[绑定到单台手机的 ADB 公钥](https://help.aliyun.com/zh/ecp/manage-keys)。标准网络的[开启 ADB 接口](https://help.aliyun.com/zh/ecp/api-eds-aic-2023-09-30-startinstanceadb)会创建公网映射，请保持关闭。服务器只接受手机固定出口地址的加密 UDP，密钥分别在各端生成，各自只配置对端的单个私网地址。禁止转发，不更改默认路由。ADB 控制能力覆盖整台手机，必须保护密钥和本机 ADB 服务。

服务仅通过网卡 `grphone` 从 `10.97.42.1` 访问 `10.97.42.2:5555`。要求服务器有专用 ADB 服务，仅监听回环地址，运行时可执行 `/usr/sbin/ip` 和 `/usr/bin/adb`。默认 Docker 网络不具备这些条件。先在云手机控制台独立核对 shell 用户 Android ID 的 SHA-256，配置 `RADAR_DEVICE_SHA256` 时仅使用去掉换行后计算的小写摘要。不得在日志、代码仓库或日报保存原值。私网模式要求关闭 RAM 密钥和外部模型，仅支持离线识别。

通过实机检查后，在预留的北京时间 09:10 至 09:25 独占时段内方可启用。配置 `RADAR_PHONE_TRANSPORT=private-adb`、`RADAR_PRIVATE_WINDOW=unattended`、`RADAR_SCREEN_BACKEND=offline` 和授权的游戏列表。每天至多巡检一次，超时不补跑。检查解锁状态、最近一分钟是否有用户操作、前台包名和当前路由。空闲信号无法确认无影客户端已经断开。人工接手前在服务数据目录创建 `pause` 并等待已有请求结束。只在退出账号和支付页面、断开人工连接后恢复。公开日报继续按原计划发送。

## 可选的百炼香港识别和首月预算

必须先完成单台权限、敏感界面和预算测试，并取得外发画面的许可。设置 `RADAR_SCREEN_BACKEND=qwen-hk`，使用示例中的香港端点和 `qwen3-vl-plus`，配置独立的 `RADAR_VISION_KEY`。不跟随重定向，不切换模型。通过本机检查的整张图片会发往百炼，OCR 仍可能漏掉昵称、头像等信息。只将与 OCR 一致的活动名及时间写入日报，丢弃模型自由文本。

仅使用一个持久数据目录、一个服务实例。首次启用时，以服务用户在同一环境执行一次 `node radar.mjs budget-init`。使用 `node radar.mjs budget-status` 查看状态。两者均需要显式指定 `RADAR_DATA`。初始化起连续 30 天额度 30 元，不自动续期。无账本、到期、冻结或余额不足都阻止新请求。切勿删除、重建或回滚账本来重置额度。

每次先预留 0.10 元。按[百炼香港模型价格](https://help.aliyun.com/zh/model-studio/model-pricing)以每百万输入 1.458 元、输出 11.667 元估算，逐次向上取整到分。无回执或缺少用量时保留预留款。用量不合法、输入超过 32,000 或输出超过 1,024 个 token 时冻结。状态数字以百万分之一元为单位。启用前须复核费率。应用账本只约束当前实例，不能限制其他调用或替代云端账单。

## 验证

Node.js 24。单测通过模拟云端请求验证逻辑，公开预览只读商店，不写入业务数据库，不调用飞书或模型。

```sh
npm ci --ignore-scripts
npm test
node radar.mjs preview --html > /tmp/game-radar-preview.html
```
