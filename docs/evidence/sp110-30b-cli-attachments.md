# SP110-30b · CLI 附件标记和文件名

基线 `203311fce`，Windows x64，Node 26.13.0，隔离文件夹。CLI 在普通参数及 `--` 后均已去掉一个附件标记。原同步解析器又去掉一个，并提前把 Unicode 空格改为普通空格。实测 `@paper.txt` 和 `@@paper.txt` 都附加了 paper.txt 的字节，字面带 @ 的文件被忽略。

同步附件解析现在从参数解析器交付的原文开始。两个参数分别附加 paper.txt 和 @paper.txt，三重 @ 也保留剩余两个。测试逐字比对文件名和正文。沿用 [Pi b6ec4209](https://github.com/earendil-works/pi/commit/b6ec4209) 的查找顺序，最多两组各五种拼写，按绝对路径去重。先试原文及截图 AM/PM 窄空格、NFD 和弯引号变体，之后再试普通空格组。只变化输入的部分，保留隐式工作目录和主目录，文件 URL 先解码。单个候选直接交给 CLI，多个候选仅 lstat 返回 ENOENT 时尝试下一个。目录、悬空链接和其他错误停止回退。Windows 上文件充当中间目录时系统也可能返回 ENOENT，按系统错误码处理。用注入验证 EACCES 和 ENOTDIR 分支，macOS 拼写在 Windows 模拟。

仅涉及 CLI 启动参数，未改热路径，跳过分配基准。独立对照还确认现有工具的异步解析、编辑预览、单次和批量写入都把 `@paper.txt` 指向 paper.txt。工具兼容性另行处理，未在此变更中切换写入对象。

类型检查、12 包离线构建和编译后 --help 示例验证通过。定向测试 92 项通过，两个 POSIX 信号用例在 Windows 跳过。

```sh
npm run check
npm run build:offline
node packages/coding-agent/dist/cli.js --help
node --expose-gc --test --test-concurrency=1 tests/cli-attachment-paths.test.ts tests/cli-args-terminator.test.ts tests/media-file-input.test.ts tests/gif-signature.test.ts tests/alpha-cli.test.ts tests/native-execution-policy.test.ts tests/source-invariants.test.ts
```
