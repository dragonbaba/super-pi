# 底部状态栏移除工具活动

原状态栏把 CodeMode 和嵌套工具分别计数，单次文件读取也会短暂显示 `codemode+1`。每次启停都请求刷新，未携带用量的结果还会再请求一次。现在由对话中的工具树展示进度。状态栏保留推理档位、用量、速度、上下文和 Git 变化。旧配置中的 `tools` 及其样式会被忽略。

在同一台 Windows 主机上比较 `9210d4f34` 与本地候选的编译扩展。每组 50 次 CodeMode 调用，40 次各带 1 个子调用，8 次各带 3 个，2 次各带 2 个。预建事件，连续派发每次调用的开始、结束，隐藏分支。仅计状态栏发出的刷新请求，未执行终端绘制。旧版每组请求 236 次，新版 0 次。含工具结果的额外测试确认无用量时请求 0 次，有用量时请求 1 次。配置分支后，两次工具完成合并成一次 Git 查询，摘要未变时没有请求刷新。

使用 `measureSteps` 采样，预热 100 组，交替运行 5 轮，每轮 20,000 组。初测仅 2,000 组，CPU 从 15 ms 变为 48 ms，短样本波动大。下表给出扩大样本后的中位数。每轮关闭后均通过受控 GC 检查，页脚弱引用释放。

| 事件回放 | 原版 | 本地候选 |
| --- | ---: | ---: |
| CPU 毫秒，括号为范围 | 124（93–172） | 31（16–32） |
| 采样分配字节/组 | 7,703 | 161 |
| 首位分配点 | 工具 Map 的 delete | 测量用 now |
| 观察到的堆峰值，字节 | 61,605,224 | 16,258,616 |
| GC 后堆增量，字节 | 1,094,064 | 47,904 |

独立时钟基准每种场景 2,000 步，主动绘制、可见时钟、隐藏时钟分别渲染 2,000、1,000、0 次，前后各场景输出哈希一致。单轮 CPU 分别从 15、31、0 ms 变为 16、47、15 ms，未证实绘制本身提速。变化集中于移除工具计数和多余刷新。事件路径未增加回调、Promise、控制器或包装对象。Git 事件共用扩展注册时绑定的处理函数。

类型检查、状态栏构建、40 项相关测试及热路径检查通过。用本机配置和模拟用量检查 80、100、120、160 列，嵌套调用前后输出一致。未接管正在运行的用户终端。

```powershell
npm run check
npm run build --workspace @super-pi/statusline
node --expose-gc --experimental-strip-types --test tests/statusline-host-compatibility.test.ts tests/tui-idle-redraws.test.ts tests/alpha-footer-scans.test.ts tests/footer-session-scan.test.ts tests/auto-compaction-percentage.test.ts tests/bundled-extensions.test.ts
npm run test:hot
node --expose-gc --experimental-strip-types scripts/bench/tui-statusline-idle.mjs --sample
```
