# SP110-29 · 公开扩展发现去重

Windows x64，Node 26.13.0，基线 `ddae946bd`。复核 [Pi #13027](https://github.com/earendil-works/pi/pull/13027)。公开导出的 discoverAndLoadExtensions 合并项目、全局和显式路径时仅按绝对路径比较。loadExtensionsInternal 会逐个初始化工厂，即使模块已缓存，注册与副作用也会重复执行。

测试通过真实工厂发出的事件计数。项目入口及全局、显式两个目录联接指向同一 index.ts，修复前工厂调用 3 次，修复后 1 次。再次发现新增 1 次。普通 Windows 目录 Probe.ts 与 probe.ts 原返回两个扩展，修复后一个。大小写敏感文件系统上的不同文件预期分别保留。

使用导入阶段相同的路径解析，再通过 canonicalizePath 识别真实目标。仅当前发现保留去重集合，首个路径继续用于来源和诊断。验证 manifest 入口抛错仅执行一次并保留首个错误，重复缺失路径只报一次。默认加载器已在包解析和路径合并处去重，普通模式和 noExtensions 加显式路径的对照均只调用一次共享工厂，后者继续跳过未指定扩展。未改直接 loadExtensions 列表语义、包信任或模块缓存。Unicode 空格沿用原解析，另见 SP110-30。

仅影响发现阶段，未改热路径，跳过分配基准。类型检查、12 包离线构建及 83 项定向测试通过。

```sh
npm run check
npm run build:offline
node --expose-gc --test --test-concurrency=1 tests/resource-source-identity.test.ts tests/context-file-identity.test.ts tests/extension-loader-lazy-virtual-modules.test.ts tests/extension-loader-compiler-entry.test.ts tests/bundled-extensions.test.ts tests/project-trust-decisions.test.ts tests/project-trust-conflicts.test.ts tests/alpha-session-replacement.test.ts tests/source-invariants.test.ts
```
