# 离线订单建议

`recommend(state)` 读取一份已核实的合成棋盘，只给出下一步建议。每次状态变化后重新计算。示例和测试使用合成数据，未接入手机输入或真实订单识别。

```js
import {recommend} from './strategy/orders.mjs';

const advice = recommend({
  screen:'board', verified:true, stable:true, overlay:false, payment:false, mergeCost:0,
  energy:12, reserve:2,
  cells:[
    {kind:'generator',chain:1,level:1,count:1,deterministic:true,energyCost:2,cooldownMs:0},
    {kind:'item',chain:1,level:1}, {kind:'empty'}, {kind:'locked'},
  ],
  orders:[{id:7,needs:[{chain:1,level:2,count:1}]}],
});
```

示例会建议使用索引 0 的生产器，预计还需 2 点体力。棋盘按行排列，格子从 0 编号。只支持固定产出一个一级物品的生产器和同链同级二合一。未知格不能填成空格。锁定格不参与合成或生产。缺失字段、额外字段、随机掉落、付费或遮挡会返回 `unverified`。

对每张订单，从最高等级向下计算缺口，先保留本单直接需要的低级物品，再将剩余库存用于升级。每条链按最低体力单价估算，价格相同时优先冷却更短的生产器。可交订单优先，其次在可行建议中优先体力开销较低的订单，同价按订单编号排序。剩余体力不能低于预留值。生产前会模拟各条合成链所需的临时空格。如果无法排出能容纳中间产物的顺序，就暂缓生产。每单独立估算，不保证多单组合最优。

| 状态 | 含义 |
| --- | --- |
| `suggest` | `mergeBestPair` 给出 `pair`，或 `tapGenerator` 给出 `generator` 索引 |
| `review` | `submitReadyOrder` 表示物品齐备，留待复核 |
| `wait` | 检查 `reason` 所示的体力、空间、冷却、未知来源或不可信快照。冷却时附带 `recheckMs` |

意图名称沿用 play-cli。输出始终包含 `source: 'order-advice'` 和 `executed: 0`。建议不能计作执行证据。

## 回归验证

在仓库根目录运行 `node --test test/order*.test.mjs`。其中 20,480 组单链库存与需求用独立的自低向高枚举算法核对最低体力。另有 25,000 个固定种子的双链单订单场景，逐步模拟生产和合成，核对每件物品只交付一次，并检查开始生产后能否完成订单。模拟覆盖固定产出的简化规则，不能用于推算真实游戏成功率。

## 多订单回放

在仓库根目录运行 `node strategy/demo.mjs` 打印固定场景统计。运行 `node strategy/report.mjs /tmp/game-rader-orders.html` 生成一个新的离线网页，可逐步回看同一份库存分配给四张订单的过程。输出路径必须尚未存在。三档起始体力分别为 16、8、3，均保留 3 点。每次生产、合成或交付后都重新规划。模拟中遇到体力、空间、冷却或步数限制会停止。

`simulate(board, {maxSteps:512})` 接收与 `recommend` 相同的输入。每步包含动作名称、订单编号、体力变化和格子差异，交单时同一物品只能用一次。输出格式为 `order-simulation/v1`。只复用 play-cli 的意图名称，设备执行数恒为 0。不向日报写入记录。复测用 `node --test test/simulate.test.mjs test/order-report.test.mjs test/review-bag.test.mjs`。
