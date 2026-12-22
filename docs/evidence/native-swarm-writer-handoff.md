# 单作者写入后的回合交接

Windows x64，Node v26.13.0。基线 `9638c6df3`。从会话记录提取调用顺序，在临时目录和本机环回模型服务上复现。协调器与工作进程均加载编译产物。没有重放用户工作区写入，没有向外部供应商发送请求。

## 复现与结果

单独派出共享作者并传入 `continueTurn: true`。在工作者读取原文件前暂停本地响应，观察主模型是否继续请求。后续安排 CodeMode 搜索、读取，再向待命作者发送不带 `requestId` 的 `note`。

| 同一脚本的观察项 | 基线 | 修复后连续三轮 |
| --- | --- | --- |
| 放行作者前的主模型调用次数，含首次派工 | 5 | 每轮 1 |
| 派工回执 | `continue_turn` | `waiting` |
| 搜索、读取 | 都被独占锁拒绝 | 两项均读到新内容 |
| 便笺 | 缺少请求编号被拒 | 均返回消息编号 |
| 作者的模型请求次数 | 4 | 每轮 4 |

工作区准入与回合交接共用写入判断，涵盖尚未开始的排队作者。追加派工重新唤醒作者时也尝试交还回合。普通便笺省略编号时按助手消息和工具调用标识去重。工作指令仍须显式编号。回归另测写入中追加便笺、重复派工、读者并行、休眠恢复、已有待办与混合工具批次。写锁仍生效，混合批次不跳过其他工具。

## 验证

- `npm run check` 和 `npm run build:offline` 通过，共构建 12 个包。`npm run test:hot` 的 27 个单元共 140 项通过。改动仅涉及派工和工作区准入，不改逐帧、逐增量或进度事件热路径。未增加定时器或轮询，沿用团队的有界回执表和关闭清理。
- 9 个团队和面板相关测试文件共 177 项通过，跳过 1 项可选的在线 MXC 验证。上表使用本机 `rg`，仓库回归用 `grep` 覆盖相同的 shell 调用和新内容断言。

构建后可在仓库根目录复跑。

```sh
node --expose-gc --experimental-strip-types --test --test-concurrency=3 --test-timeout=35000 tests/swarm-preview.test.ts tests/swarm-team.test.ts tests/swarm-host.test.ts tests/swarm-admission.test.ts tests/swarm-worker.test.ts tests/swarm-panel.test.ts tests/worker-dock.test.ts tests/native-swarm-bench.test.ts tests/native-swarm-evaluation.test.ts
```
