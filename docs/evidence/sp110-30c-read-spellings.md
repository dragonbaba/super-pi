# SP110-30c · 读取和搜索的路径拼写

从 `aac325dc8` 复核 Pi [74be1a01](https://github.com/earendil-works/pi/commit/74be1a01)、[0eff2eb1](https://github.com/earendil-works/pi/commit/0eff2eb1) 和 [b6ec4209](https://github.com/earendil-works/pi/commit/b6ec4209)。Windows x64，Node 26.13.0。`@a　b` 和 `@a b` 同时存在时旧宿主和 Agent 优先命中普通空格文件。旧自定义读取还会先查本地，再把已转换的路径交给后端。

CLI、宿主、Agent 共享拼写顺序。单个拼写无需候选数组，多种拼写至多两组各五个。逐个解析并在原数组内去重，查找结束或中止即释放。仅 ENOENT 或自定义 exists 返回 false 时尝试下一项。isDirectory 返回 false 表示文件。自定义 access、exists 和 isDirectory 使用原接收者，每个位置至多探测一次，绑定授权后只试该位置。宿主 lstat 保留悬空链接，权限拒绝或取消时停止。读取缓存按已授权路径查找，命中时重新校验并消费绑定，未命中留给实际工具。通用路径解析不再折叠 Unicode 空格，编辑兼容候选另由 30d 核实。

本机验证普通文件、同名目录、文件 URL、取消、离线、自定义后端、授权后新增另一拼写及下一次重新授权。read_media 也直接采用核准的实际路径并保留读前读后身份检查。两份 WAV 同名拼写交错出现时，当前调用和下次调用分别逐字节核对 3,200 字节 PCM。实际调用 ls、rg 和 AST 子进程，find 使用自定义 glob 及宿主授权测试。macOS 拼写在 Windows 模拟。未测试真实 MXC 或外部服务。Windows 按现有策略跳过真实 Evidence Ledger 命中。

## 同机成本

- 解析器对照用普通文件、全角空格只存在普通版、PM 窄空格、分解重音加弯引号、缺失文件等比例轮换。每轮预热 100 次，计 3,000 次，按基线、候选、候选、基线排序，计时和分配采样分跑。每轮输出路径序列 SHA-256 一致。首次普通路径 0.425 / 0.136 ms，计时轮总耗时 101.9–109.9 / 105.8–110.0 ms，CPU 125–172 / 125–203 ms。采样主点 V8 API，6,640–6,835 / 7,845–8,666 B/次，堆峰值最高 12.49 / 12.55 MB，强制 GC 后首轮采样堆增量 381 / 78 KB。
- 分开采样每种路径 3,000 次。普通文件省去 access 预探测，54–57 → 6–7 ms。全角空格回退必须先查原名，53–55 → 134–136 ms，约增加 6–7 KB/次。窄空格 117–118 → 132–133 ms，重音加弯引号 239 → 265–273 ms。保留额外文件身份检查。这里只计路径解析，结果不能外推成完整读取的加速。
- 读取窗口 6 组工作计数相同。小文件 1、8、32 KiB 的 P95 分别 0.573/0.580/0.616 → 0.519/0.637/0.545 ms。中部、尾部和单行 2.688/4.651/0.447 → 2.660/4.707/0.382 ms。分配轮各读取 66,256,896 字节，24 开/关、264 次 read、完整文件复制 0，堆峰值 35.41 → 35.42 MB，结束 20.87 → 20.89 MB。GC 轮 11 个引用残留 0。Ledger 10 万次结构查找，4 个引用全部释放。未增加逐行、逐帧或缓存查询回调。自定义后端异步探测及一次结果对象属于单次调用准备。

## 复跑

`npm run check` 和 `npm run build:offline`（12/12）通过。`node --expose-gc --test --test-concurrency=1 tests/read-path-spellings.test.ts tests/native-execution-policy.test.ts tests/evidence-ledger-read.test.ts tests/evidence-ledger-source-invariants.test.ts tests/cli-attachment-paths.test.ts`。连同原生文件、读窗口、grep、子代理和源码约束共 456 项，413 通过，43 项按平台、真实沙箱及专项环境条件跳过。绑定媒体路径后重跑类型检查、离线构建和含 `tests/read-media.test.ts` 的相关测试，74 通过，4 跳过。

分别用 `node --expose-gc scripts/bench/read-windowing.ts` 加 `corrected-timing`、`allocation`、`gc`，以及 `node --expose-gc scripts/bench/evidence-ledger.ts gc <任务临时目录>`。
