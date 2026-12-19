# 压缩历史、工具渲染和搜索的性能复测

Windows x64，Node 26.13.0。基于 `f5da723ef` 和本地[后台任务修复](background-task-display.md)，逐项复现、修改和验证。搜索对照用该提交的原始 grep 实现。使用离线会话、真实组件和本地子进程。耗时是同机单轮样本，采样堆峰值、进程 RSS 和回收后堆增量分开报告。

## 1. Responses 压缩历史

对内存会话写入旧消息，提交保留尾为空的检查点，再追加一条固定消息。预热 100 次，测 500 次，每次核对后缀内容和对象身份。原实现每次构造整个分支，现从叶节点回溯到最近检查点。测试负载每次只访问叶节点及其父项，`getBranch()` 调用为 0。

| 旧消息数 | 原访问项数 | P95 毫秒，修复前 → 后 |
| ---: | ---: | ---: |
| 500 | 502 | 0.0121 → 0.0012 |
| 5,000 | 5,002 | 0.0853 → 0.0007 |
| 20,000 | 20,002 | 0.4100 → 0.0008 |

最大组堆峰值增量 24,557,472 → 944,240 B，两次 GC 后增量 17,568 → 25,656 B。改善集中在临时分配。实际开销随当前后缀和保留范围增长。旧格式仍须回溯查找保留起点。分支切换、检查点替换、保留顺序和图像投影校验均有回归。独立的 2,048 次压缩请求估算没有序列化和未释放的活动对象。

## 2. 工具结果渲染

每组预热 5,000 次，直接更新 20,000 次。原先每次都创建结果和选项两个对象。内置及[显式选择复用的回调](../tool-renderers.md)现在借用组件内的结果视图和只读选项。同步重入或回调替换时使用独立对象。默认第三方回调仍有 40,000 个包装对象，渲染上下文始终独立。

| 场景 | 包装对象 | 采样 B/次 | P95 毫秒 |
| --- | ---: | ---: | ---: |
| 内置 | 40,000 → 0 | 787 → 733 | 0.0015 → 0.0014 |
| 自定义，启用复用 | 40,000 → 0 | 1,096 → 1,003 | 0.0018 → 0.0019 |

四组最终标记和散列一致。通用路径 844 → 798 B/次，图片路径 1,150 → 1,358 B/次，另一次图片采样 1,164 B/次。这两条路径本来就没有包装对象。剩余分配包括 `getRenderContext`、`addChild` 和基准投递。上述数据仅支持减少包装分配。按 20 次更新合并投递时，1,000 次投递后内置 Promise 和调度残留均为 0。

独立组件探针定期抛错，20,000 次更新只观察到一个借用视图。堆峰值 31,308,576 B，四次 GC 后相对起点 −8,160 B，抽查 400 个旧负载引用全部回收。混合选区和浮层的 5,000 项、5,000 帧无采样复测 P95 0.0453 ms，每帧访问 32 项、生成一个帧字符串，完成项重绘和全历史回退均为 0。RSS 峰值 116,236,288 B，销毁后堆增量 15,064 B，8 个周期受测残留引用为 0。

## 3. 搜索上下文和错误输出

- 自定义 `readFile` 仍按接口整串读取，按连续文件保留当前字符串。滑动窗口扫描所需行，输出预算满后只累计边缘变化，保留精确的重复行数和字节数。8,388,632 B 文件读取一次，整文件拆行 65,540 → 0，结果仍为 3 行、77 B。原生路径整文件读取 0 次。6 次自定义搜索的采样分配 19,553,628 → 16,962,091 B/次，堆峰值 76,186,760 → 71,463,024 B。`replace` 和 `split` 消失，字符串解码和 `fileLineEnd` 处的整串展开仍有成本。
- 在预先构造的 8 MiB 字符串头部命中，交替运行，各预热 2 次、测 14 次，含本地 rg 的中位耗时 8.94 → 7.44 ms。另一个 4 MiB 字符串探针中，6 次搜索堆峰值增量 33,968,400 → 917,352 B，GC 后增量 232,928 → 252,296 B。原生与自定义路径在成功、错误和取消后，分别抽查 8 和 5 个弱引用，均释放。
- 60 组混合换行、Unicode、长行和窗口对照，含 39 组截断，文本和详情全部一致。原实现将 16 万行展开为函数参数时栈溢出。消除展开后，100 个重叠窗口从逐窗扫描的约 676 ms 降到约 14 ms，总计 16,000,100 行、340,891,599 B，保留 51,192 B。此处对照为能完成的中间版本。
- rg 和 fd 持续排空 stderr，按现有 50 KiB 预算保留首尾并标记截断，跨块 UTF-8 恢复正常，退出码和独立清理错误保留。8,388,631 B 样例返回 51,220 B，含 20 B 标记。结果返回时堆增量 19,635,576 → 346,408 B，此项输出量有意改变。共享尾部缓冲的离线 MXC 测试投递 16,384 块，保留 32,768 B，投递中没有新缓冲、视图或字符串，结束后无监听器残留。

## 复测

为子进程指定同一个独立的 `.task-tmp` 子目录作为 `TMP`、`TEMP`、`TMPDIR`。先通过 `npm run check` 和 `npm run build:offline`（12/12 包），再运行测试。45 个相关测试文件共 649 项，640 通过，9 跳过，0 失败。跳过项为 5 个 POSIX 场景和 4 个真实 MXC 场景。未向线上模型发请求。下列命令覆盖核心回归和基准。

```powershell
node --expose-gc --experimental-strip-types --test --test-concurrency=3 tests/compaction-request-epoch.test.ts tests/compaction-request-boundary.test.ts tests/tui-tool-leaf-closeout.test.ts tests/tool-result-presentation-ui.test.ts tests/tui-frame-hot-paths.test.ts tests/grep-display-path.test.ts tests/grep-context-allocation.test.ts tests/native-search-lifecycle.test.ts tests/mxc-output-hot-paths.test.ts
node --expose-gc --experimental-strip-types scripts/bench/tui-tool-leaf-allocations.ts --updates 20000 --warmup 5000
node --expose-gc --experimental-strip-types scripts/bench/tui-tool-leaf-allocations.ts --updates 20000 --warmup 5000 --borrow-custom
node --expose-gc --experimental-strip-types scripts/bench/tui-tool-leaf-allocations.ts --updates 20000 --warmup 5000 --borrow-custom --paced
node --expose-gc --experimental-strip-types scripts/bench/tui-frame-allocations.ts --frames 5000 --warmup 500 --lifecycle-cycles 8 --alt-control mixed --timing-only
node --expose-gc --experimental-strip-types scripts/bench/grep-context.ts counts 65536 1 --custom
node --expose-gc --experimental-strip-types scripts/bench/grep-context.ts profile 65536 1 --custom
node --expose-gc --experimental-strip-types scripts/bench/grep-context.ts lifecycle 65536 1 --custom
```
