# 混合成员派工和底栏人数

在 `a141791cf` 上按调查员三人、作者两人、验证者一人提交，原校验在创建成员前拒绝整批。宿主现在先按原顺序校验和记录重试指纹，再按职责分组绑定路由。作者顺序保持不变，调查员可以引用同批作者，验证者要等全部作者。不同顺序不能冒充原请求重试。盲组、权限和执行容量检查保留。

底栏用“当前休眠”和“累计完成”区分可恢复与已终结的成员。重新排队会减少休眠人数。显式开启新任务时移除旧结束和待命记录。仅改状态变化时的字符串，沿用成员计数与帧缓存。

离线 232 项通过，1 项真实 MXC 条件测试跳过。六人派工一次接纳。四人混排会话使用编译后的成员和本地合成响应，验证两名作者与一名调查员重叠，验证者等待。没有请求在线模型。

同机 Node 26 的底栏基准中，修改前后各 100,000 次稳定读取均为零帧、零刷新。5,000 次转换均产生 5,000 帧和刷新。首轮 CPU 31/47 ms，新版再测为 47、31、31 ms。首轮每次转换采样分配 4354/4406 字节，主要来自截断和遍历。峰值 RSS 115724/115536 KiB，回收后堆 20250864/20246016 字节，两个引用均已释放。耗时波动，未声称提速。

```powershell
node --expose-gc --experimental-strip-types --test --test-concurrency=1 tests/swarm-admission.test.ts tests/swarm-team.test.ts tests/swarm-host.test.ts tests/swarm-preview.test.ts tests/swarm-panel.test.ts tests/worker-dock.test.ts tests/tui-hot-paths.test.ts
node --expose-gc --experimental-strip-types scripts/bench/tui-worker-dock.ts
```
