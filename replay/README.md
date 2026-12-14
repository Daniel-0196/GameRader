# 用原片检查 Yumtopia 纸袋引导

这是一套离线回放工具，覆盖 720×1280 英文版开场、进厨房和两步纸袋引导。它复用 [MaaFramework](https://github.com/MaaXYZ/MaaFramework) 的内存识别接口，用 OpenCV 逐格匹配，参考了 [MergeBot](https://github.com/cheadrian/mergebot) 的棋盘识别思路。没有复制游戏素材、第三方脚本或接入设备控制。不会触发 ADB、定时采集、群消息或模型请求。

## 在有录像的机器运行

需要 Node.js 22.13 以上及 Python 3.12。依赖只安装到独立环境。运行目录为仓库根，私有媒体和生成报告放在仓库外、仅操作者可访问的目录。只处理可信的本地录屏。

```sh
python3.12 -m venv "$HOME/.venvs/gr-replay"
export MAA_PYTHON="$HOME/.venvs/gr-replay/bin/python"
"$MAA_PYTHON" -m pip install --only-binary=:all: -r replay/requirements.txt
"$MAA_PYTHON" -B -m unittest replay.test_sampling replay.test_vision
node --test test/replay.test.mjs
node replay/run.mjs "$CLIPS" --check
```

将 `CLIPS` 指向已有私有目录（0700），包含 pilot.mp4、kitchen.mp4、guide1.mp4、merge1.mp4、guide2.mp4 五段未剪辑原片。优先用已复核的 guide1-clear.png 和 merge1-clear.png 作为两帧参考。没有参考图时，取原片 guide1 约 5.2 秒和 merge1 约 7.8 秒的清晰帧。同一批录像参与了标定和回归，不能据此推断其他版本的识别率。原始素材不随仓库分发。

- `--check` 对照原片逐帧标注的时间区间。有错报、漏报、重复候选事件或漏掉升级就报错。时间标签只在检查阶段使用。
- `--sample` 单独读同目录的新录像 sample.mp4，仍需两张参考图或原标定视频。该选项和 `--check` 互斥。
- 可另加 `--lab /path/to/acceptance-report.json` 或 `--lab /path/to/autonomous-play-report.json`。用 [play.mjs](../play.mjs) 在本地提取合成原语的确认数，或独立统计拖动和棋盘版本变化。不要把内部报告传到其他机器。

在媒体目录里打开同名的 replay-*.html，点关键事件定位原片。JSON 的时间以毫秒计，格子按每行 7 列从 0 编号，网页行列从 1 编号。P50 和 P95 统计所有帧的视觉处理耗时，含未进入棋盘的快速筛除，不含解码和设备延迟。elapsedMs 包含启动、解码和分析，不含报告写盘。

图标识别先用积分图计算每个可能偏移位置的四个分区色值总和。若每个位置的误差下界都已达到原有平均绝对误差上限，则跳过该模板。留下的模板仍要通过原有的相关系数和逐像素误差检查。测试覆盖全部 225 个偏移位置及误差边界。

## 如何读结果

1. 独立的 Maa 工作进程识别引导语，避免 Python OpenCV 与 Maa 自带的原生库冲突。物品匹配要求轮廓和颜色都接近参考帧，灰暗背景里的同形物品不参与配对。
2. 搜索 7×9 网格。第一步选择唯一上下相邻的折叠袋，按从上到下提出假设。第二步识别已打开的袋子和右侧对应格。连续至少 3 帧且跨越 120 毫秒才提出候选。引导手遮挡时重新等待，相同候选在同一段中只记一次。
3. 第一对出现后，在 2.5 秒有效期内同时看到源格空、目标格升级、二级物品标签和计数器外观匹配，连续复核后记录一次画面变化。没有第二次升级样本，第二对只能形成候选。无法从回放证明执行来源、全盘状态或资源守恒。
4. `tutorial-replay/v1` 使用与 play-cli 一致的 `mergeBestPair` 意图名，保留独立来源和 `executed: 0`。原片验证、GameLab 验收、云端采集分别计数。未改变 [merge-step.mjs](../merge-step.mjs) 对实际动作凭据和完整棋盘的要求。

## 如何选择采样频率

全帧模式的 `--check` 会另做一次采样实验。对同一段 merge1 录像，按每个采样周期内的 100 个等距起点分别模拟固定 10 Hz 和自适应 8 Hz。选择每个时刻到达的第一帧，时钟落后时不复制旧帧。比较相同判定条件下能否找回正确位置和时间的升级。复用原片观测，只向策略提供它选择的帧，未模拟网络延迟、丢包及输入。

加 `--adaptive` 即可在解码过程中减少识别次数。通常每 125 毫秒分析一帧。发现选中拖动或结算提示后，接下来 650 毫秒内检查每帧，重复出现会顺延。跳过的帧标为未采样，不复用之前的判断。该方式仍解码每一帧，只减少识别开销。与 `--check` 一起使用时，只核对有采样的标注帧及关键事件，不运行全帧实验。
