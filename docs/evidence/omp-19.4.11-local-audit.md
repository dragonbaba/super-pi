# 本机 OMP 19.4.11 与 Super Pi 对照

基线为 Windows、Node 26.13.0、Super Pi `9e5efd13f`。以 `omp --version` 和 Bun 全局安装中 `@oh-my-pi` 的源码为准。检查了会话恢复与列表、分支树、请求诊断和部分终端、provider 修复。全部性能样本为合成数据。

## 1. 恢复会话时按新块查找换行

OMP 的 `pi-coding-agent/src/session/session-loader.ts` 先判断新块中是否有换行。Super Pi 的 `loadEntriesFromFile` 每次读取 1 MiB，把未结束记录与新块拼起来，从头查找换行。单行越长，反复处理同一前缀的次数越多。

对照原型保留相同块大小、StringDecoder 和 JSON.parse，跨块行只在行末拼接。输入含合法会话头、CRLF、坏行、空行、长字符串中的中文和 emoji，以及无尾换行的最后一条记录。两侧解析结果深度相等。各规格交替执行五次，表内为耗时中位数。范围计数来自每次换行搜索的起止位置，单位为 UTF-16 码元，不代表物理磁盘读量。

| 长记录 | 现行 / 原型耗时 | 现行 / 原型累计换行搜索范围 |
| --- | --- | --- |
| 4 MiB | 5.7 / 4.3 ms | 14,679,717 / 4,194,521 |
| 16 MiB | 54.8 / 23.2 ms | 159,381,513 / 16,777,433 |
| 32 MiB | 168.9 / 46.8 ms | 587,198,265 / 33,554,649 |

32 MiB 时 CPU 中位数为 172 / 47 ms。每侧另启三个进程读取同一文件，读取前后进程峰值 RSS 增量的中位数为 356 / 161 MiB。解除结果引用并强制 GC 后，两者的 JS 堆均回到读取前附近。上述 A/B 比较的是 Super Pi 生产读取器与 Node 原型。

## 2. 重开 /resume 复用已验证的列表摘要

OMP 的 `session/session-listing.ts` 先提供已验证或已索引的行，并允许完整扫描稍后返回。Super Pi 的选择器等待 `SessionManager.list` 返回完整结果。构造 32 个会话，每个包含一个头和 16 条各带 16 KiB 文本的消息。连续三次调用现行列表入口，每次都解析 544 条、8,467,958 个文本码元。输出内容和顺序逐次相同。

作为收益上限的简单进程内原型，在同一目录再次列出时核对文件名、设备、文件标识、大小与纳秒级修改及状态时间，任何变化均重新调用完整生产扫描。七轮交替测量，稳定目录的中位数为现行 10.2 ms、原型 0.26 ms。另验证了追加命名、改名、删除后更新结果。正式实现需处理跨进程改写和扫描期间文件变化，限定缓存容量及生命周期；本次未测冷启动索引收益。

## 3. /tree 重用已结束的分支列

给主线每一步增加一条短侧枝，主线排在第一子节点，选择主线末端。实际 TreeSelector 在 80 列、24 行终端中渲染，主线分叉次数为 8、32、128、256 时，所选行在裁剪前分别生成 24、96、384、768 个前缀字符。20 次渲染计为一组、五组中位数，单次分别为 0.17、0.41、0.96、2.02 ms。四组均仍能显示选中的正文。

本机 OMP 的 `layoutForkTree` 在相同 513 节点树上保留全部节点，主线末端深度为零，最多同时使用两列。此项比较布局结果；没有测量替换后 Super Pi 的帧耗时。适合独立修复，维持既有筛选、折叠、选中项定位和键盘导航。

## 功能候选与复核入口

OMP 的 `session/request-trace.ts` 区分等待响应头、等待首帧和流中静默。Super Pi 已有重试倒计时。值得单独做延迟夹具，确认用户在哪个阶段看不到诊断，再决定是否补显示。本次没有验证这项能降低请求耗时。Mistral 的 `model_length` 在 Super Pi 已映射为 `length`。

构建后可单独复核长行生产入口。将仅含合成数据的 JSONL 路径传给以下命令；增加单条 JSON 字符串长度可复核曲线，避免用普通短行数量替代单行长度。

```powershell
node --input-type=module -e "import {loadEntriesFromFile} from './packages/coding-agent/dist/core/session-manager.js';const t=performance.now();const entries=loadEntriesFromFile(process.argv[1]);console.log({entries:entries.length,ms:performance.now()-t});" $fixturePath
```
