# 用游戏画面核对操作效果

[Freefall](https://github.com/walidboulanouar/freefall/blob/2f7aa07bdc65e59bf2c5cd8bcf36132e975fa900/README.md) 是面向桌面的开源项目。这里参考了它的公开实现。未发现它提供了 SkyDive 的内部模型、训练数据或实现。OpenAI 公开的 [SkyDive 使用说明](https://help.openai.com/en/articles/20001745-using-skydive-on-your-mac) 介绍了 Mac 上的产品行为。

## 哪些思路适合云手机

| 公开实现 | 游戏画面的问题 | GameRader 的处理 |
| --- | --- | --- |
| [按序号和时间保留最近帧](https://github.com/walidboulanouar/freefall/blob/2f7aa07bdc65e59bf2c5cd8bcf36132e975fa900/src/freefall/capture/ring.py#L12-L69) | 手指循环演示，某一帧可能遮住物品 | 在香港内存里短时采样。先确认同一棋盘和同一对物品，再看手势方向，结束时清空图像 |
| [缩略图差异](https://github.com/walidboulanouar/freefall/blob/2f7aa07bdc65e59bf2c5cd8bcf36132e975fa900/src/freefall/capture/gate.py#L36-L72) | 数字闪动能改变整张图的摘要 | 局部测量只用于选取观察时刻。棋盘、按钮和费用相关内容要另外核对 |
| [判断计划是否过期](https://github.com/walidboulanouar/freefall/blob/2f7aa07bdc65e59bf2c5cd8bcf36132e975fa900/src/freefall/brain/loop.py#L935-L977) | 截断的标记在某个时刻看起来像倒计时 | 宽范围复核与原来信号不一致时，可申请一次新的独立观察。旧图不能提交为操作依据，新的整批画面仍须通过全部检查 |
| [重复动作识别](https://github.com/walidboulanouar/freefall/blob/2f7aa07bdc65e59bf2c5cd8bcf36132e975fa900/src/freefall/brain/loop.py#L899-L934) | 动画一直在动，但游戏可能没有前进 | 检查动作回执和期望的游戏状态。保留预留记录，未确认操作绝不补点 |
| [核对任务效果](https://github.com/walidboulanouar/freefall/blob/2f7aa07bdc65e59bf2c5cd8bcf36132e975fa900/src/freefall/brain/loop.py#L979-L1050) | 设备收到拖动，物品未必合成 | 独立检查原来两格，源格腾空且目标格稳定变化才认可这次视觉效果。物品升级、资源消耗和引导结束分别取证 |

桌面菜单常有可访问性元素名称。游戏可能把整个棋盘画在同一个表面上。GameRader 让模型从已核实的动作类别中选择，坐标来自同一局游戏的几何测量。旧的格子编号只用于追踪效果。换了棋盘必须重新识别。

## 怎样判断有效

用同一批清晰帧比较固定中间帧与按运动量选择的中间帧。始终保留首尾，计算候选帧与前后相邻帧在背景区域的通道绝对差，取两侧较大的数。只有差值明显降低才换帧。旧中间帧仍检查费用与敏感提示。

`stillBoard.settle` 依次记录清晰帧数、原中间帧差值、新中间帧差值和是否换帧。差值放大一百倍并取整。差值降低本身不计游戏进度。`replanned` 记录同一段手势因前后观察不一致而重新取样，仍受原先四批上限限制。

最后核对时，`stillBoard.changes` 每行只保存两个物品附近、手指经过的其余区域、受保护的计数区、画面其他区域的变化像素数，以及计数区的最大色差。所有核对都失败且没有预留动作时，服务器可以优先重新观察一次。旧计划随即作废。

评估时分别统计识别到的手势、模型决定、设备回执、操作后两格变化、引导结束。前三项都不能代替最后两项。运行细节见[云手机轮转](four.md)，本地回放见 [play-cli 复核](play.md)。

## 数据去向

服务器继续使用现有私网、设备绑定和本机控制模型。没有在 Mac 安装或运行 Freefall，没有接入它的音频、桌面录制、指针服务或账号。没有增加模型提供方。未通过脱敏的画面不发送到外部，原始文字、截图、账号和密钥都不写入回归用例。
