# 四款二合游戏的云手机观察

当前选中四款。设备包名由 [phone-catalog.mjs](../phone-catalog.mjs) 固定。轮转模式只检查这四个目标，原日报的三款设备配置和五款商店配置独立保留。

| 游戏 | 第一次实测重点 | 还需要的证据 |
| --- | --- | --- |
| [Gossip Harbor · 绯闻港口](https://play.google.com/store/apps/details?id=com.mergegames.gossipharbor) | 订单栏与节日目标 | 同等级下活动开启前后的订单位和奖励变化 |
| [Tasty Travels](https://play.google.com/store/apps/details?id=com.fatmerge.global) | 收集相册和工坊 | 任务奖励是否实际进入相册、重复卡如何处理 |
| [Travel Town](https://play.google.com/store/apps/details?id=io.randomco.travel) | 生产器和冷却 | 来源、产物、等待时间及资源消耗 |
| [Foodstars](https://play.google.com/store/apps/details?id=com.merge.game.foodstars) | 订单和阶段目标 | 交单、赛季任务和收集进度是否关联 |

## 设备运行

默认只读前台。由设备管理员在已登记且私有的数据目录下，以服务账号执行 `node /path/to/ops/focus.mjs activate-four` 才会开启四款模式。仅在私网绑定设备空闲时运行。重复启用不会延长当前安装窗口。单独停用四款模式的命令为 `node /path/to/ops/focus.mjs pause-four`，它会恢复默认前台观察。需要人工接管时先使用原服务的全局 pause 并等待本轮结束。

- 每轮先检查设备及安装来源。仅在启用后四小时内、剩余至少 4096 MiB 且两次定向检查确认无安装或残留时，才可能进入 Play 详情页。复核官方商店前台、目标标题、发行方和两次稳定的免费 Install 后，每个包最多请求一次。保留预约标记，实际安装结果以之后读到的来源和版本为准。
- 如果提示需要验证、同意条款、支付或页面不明，停止相应操作。若存在未确认的商店请求，禁止重试。人工安装已核准目标后，下一轮会重新检查来源。
- 轮转只启动已核实的四款应用。不会点击游戏内界面、接受协议、建立档案、消费、提交订单或上传截图。屏幕内容和商店界面仅在服务器内存中处理，观察记录仅保留有限类别和时间。限时任务的强制结束可能留下 focus.lock，管理员应先确认没有任何活动进程。
- 每个观察样本检查两帧，按两种文字布局分别识别。两轮均一致才记录。没有明确结果时留下阻断或无法分类的原因。已获得画面不表示活动开放。观察记录保留最近 96 轮。
- 发生拦截的游戏从主动轮转中暂时排除。不要清除安装或游戏操作的预约标记。不能用后来显示的新页面推断之前的点击已成功。

## 查看结果

用项目受限 SSH 的 `status` 输出作为第一份 JSON。下列命令只需 Node.js 24。第一条读取四款公开商店页面，第二条用已有文件离线生成面板。面板不会自动刷新，也不会发送到群里。

```sh
node ops/four-store.mjs > store.json
node ops/four-panel.mjs phone.json store.json /absolute/private/four.html
```

`device.apps` 给出安装来源核实结果，`focus.state` 给出当前阶段，`coverage` 按游戏统计前台检查次数、获得有效画面的次数和两帧提示一致次数。详情只包含固定类别。使用 [play-cli 复核流程](play.md) 处理观察队列，不能将其他项目中的进度计算成云手机进度。
