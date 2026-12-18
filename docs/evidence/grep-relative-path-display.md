# 宿主 grep 的相对路径显示

基线 `00ea4a31c4`。根目录、普通目录及三个以双点开头的合法目录各放一个同名文件。实测五条命中被统计为两个文件。现按完整父目录段和绝对路径识别越界，单文件显示文件名。相对路径在切换文件时计算一次，先排除再格式化。上下文与摘要复用显示路径，缓存仍按原始路径区分文件。

Windows x64、Node 26.13.0 的离线候选通过类型检查、构建和七个文件的 77 项测试。普通、流式和自定义上下文都返回五个路径。另测跨盘符、跨 UNC 共享、单文件与 #549 的排除行为。

审计链路为 rg JSON → onLine → 排除与显示 → 上下文存储及 formatBlock → 摘要去重 → 清理。没有新增逐行回调、Promise、控制器或包装对象。保留每条已接收匹配的元数据，不使用对象池。4096 行、上下文 1 的计数为 6 条 JSON、3 行保留、74 字节、0 次回读或整文件切分。成功、错误、中止及部分输出异常后 8 个弱引用均释放，四组管道关闭且监听器归零。路径排除基准 2000 轮后残留为 0。

同机各三次 profile（每次六次搜索），基线与候选的每搜索采样字节中位数为 135384 和 142545，峰值堆中位数为 21708272 和 21635760 字节，基准进程 CPU 中位数为 484 和 391 ms。采样包括 inspector、进程启动和环境枚举，候选采样字节略高，不能据此认定性能改善。

```powershell
npm.cmd run check
npm.cmd run build:offline
node --expose-gc --import tsx --test --test-concurrency=2 tests/grep-display-path.test.ts tests/grep-context-stream.test.ts tests/grep-context-allocation.test.ts tests/grep-config-isolation.test.ts tests/native-execution-policy.test.ts tests/tui-hot-paths.test.ts tests/native-search-trust.test.ts
foreach ($phase in 'counts','profile','lifecycle') { node --expose-gc --experimental-strip-types scripts/bench/grep-context.ts $phase 4096 1 }
node --expose-gc --import tsx scripts/bench/search-exclusion-paths.ts
```
