# Swarm 盲组与接管链归档

[SV-02 的 R5](../native-swarm-verification-plan.md#31-本次离线复现)续项。基线 `eac7d183d` 已能轮换[共享成功成员](swarm-member-turnover.md)。用盲组成功、盲组失败、共享接手成功、共享失败后本地确认四种交接循环测试。即使读完报告并确认唤醒，基线在 1,024 次交接后仍因记录满而无法继续。

## 处理方式

- [宿主](../../packages/coding-agent/src/core/swarm/host.ts)返回实际组名。首次轮换后，新组按批次分配独立后缀，重试沿用原回执。旧组失效后无法用其偏移读取新组。
- [分页](../../packages/coding-agent/src/core/swarm/reports.ts)按已返回条目和正文分别推进。复用序列化后的行及字节数。预览不确认正文。重新翻页时，[协作板](../../packages/coding-agent/src/core/swarm/board.ts)保护未读部分，整组仅在进入或退出完整读取状态时重新核对回收资格。正文过期时清掉冻结数组，按需重建。组内有成员迁出后释放组索引，其余成员仍可单独查询。
- [团队](../../packages/coding-agent/src/core/swarm/team.ts)在接管完成后释放失败链索引。原诊断需已读，未确认的外发信和依赖仍保护成员。退出时释放行、地址和对应通知。保留累计终态计数，单独保存当前任务被跳过的审查关系。切换任务清除该摘要。详见[协议](../native-swarm-design.md)。
- 首次揭示才通知面板。团队创建时绑定一次回调。分页、进度通知和帧路径未增加逐条闭包、Promise、控制器或定时器。继续使用板内队列，每名成员至多各一个记录和正文回收引用。销毁时清空。

## 同机测量

Windows x64、Node 26.13.0。使用[成员基准](../../scripts/bench/swarm-members.ts)的原生宿主、内存会话和模拟 Worker，每 400 次换任务。每次核对原身份、读取、重复提交和关闭。两版各跑三轮 1,024 次交接，成功正文 1 字节。CPU 列为三轮原值，其余为中位数。分配采样间隔 8 KiB，堆每 64 次采样，结束后受控 GC 四次。

| 版本 | CPU，ms | 墙钟，ms | 采样分配，B/人 | 堆峰值 / 回收后，MiB | 峰值 RSS，MiB |
| --- | --- | ---: | ---: | ---: | ---: |
| 基线 | 485、312、313 | 317.7 | 80,046 | 83.83 / 55.33 | 209.97 |
| 候选 | 516、313、328 | 317.1 | 81,245 | 83.58 / 55.47 | 209.52 |

两版首轮 CPU 偏高。候选 CPU 中位数增加 15 ms，采样分配增加约 1.5%，回收后堆增加 0.14 MiB。主要分配点为排序、迭代和宿主执行。短样本无法判定耗时差异是否稳定。

候选单独跑 10,000 次交接，成功正文 4 KiB。启动、关闭、读取和重试各 10,000 次，成功与原始失败各 5,000。最后保留 1,024 人，活动和驻留均为零。每 2,500 次验证首份盲组提交的弱引用已释放，回收后堆依次为 56.14、56.26、56.28、56.35 MiB。CPU 3,954 ms，采样分配 79,536 B/人，峰值堆 94.23 MiB，结束后 55.90 MiB，峰值 RSS 242.29 MiB。

面板稳定读取 20,000 次、进度栏 100,000 次均无新增帧。两组件各切换 5,000 次，恰好更新各 5,000 帧。面板 CPU 从 93 到 95 ms，采样分配从 7,158 到 7,219 B/帧。进度栏 CPU 从 31 到 32 ms，采样分配从 4,407 到 4,371 B/次，两份被跟踪对象均释放。单轮组件测量未覆盖物理终端写入。未测真实模型、跨进程恢复或持久会话重交。

## 复验

按仓库约定设置子进程的独占临时目录。两版使用同一基准文件。基线增加 `--mixed --short` 且省略 `--prefix` 可复现容量耗尽。候选通过类型检查、离线构建、141 项热路径检查和 224 项相关测试。

```powershell
npm run check
npm run build:offline
npm run test:hot
node --expose-gc --experimental-strip-types --test --test-concurrency=2 tests/swarm-team.test.ts tests/swarm-admission.test.ts tests/swarm-panel.test.ts tests/worker-dock.test.ts
node --expose-gc --experimental-strip-types --test --test-concurrency=1 --test-name-pattern="member turnover preserves|completed verifier keeps|native controls link|both isolated submissions|Swarm controls explain|spawn accepts requestId|Swarm TUI commands|blind review reminds|native control delivers exact|direct disposal with a live team|ten idle prompts|only an unmatched archived spawn" tests/swarm-host.test.ts tests/swarm-preview.test.ts
node --expose-gc --experimental-strip-types scripts/bench/swarm-members.ts --mixed --prefix --short
node --expose-gc --experimental-strip-types scripts/bench/tui-swarm-panel.ts
node --expose-gc --experimental-strip-types scripts/bench/tui-worker-dock.ts
node --expose-gc --experimental-strip-types scripts/bench/swarm-members.ts --mixed
```
