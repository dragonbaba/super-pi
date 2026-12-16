# SP110-30a · 按扩展文件名原样加载

基线 `e74a7bf3b`，Windows x64，Node 26.13.0。核对 [Pi 74be1a01](https://github.com/earendil-works/pi/commit/74be1a0143b2104a41b6a80ec3cca51bf283f8cd) 的扩展部分。配置四个不同的本地模块，文件名 a 和 b 之间依次使用 U+3000、普通空格、U+202F 和 U+00A0。每个工厂发出独立的序号。原公开发现只执行序号 1，普通空格模块替代了另外三项。

显式发现、导入及项目可信度决定前后的路径比较不再转换 Unicode 空格。发现列表已由绝对路径组成，沿用 [SP110-29](sp110-29-extension-identity.md) 的真实路径去重。公开接口和默认加载器现在都按 0、1、2、3 各执行一次，默认加载器拒绝项目信任后仍只保留指定模块，重载后再次各执行一次。未改变信任规则、工具参数和 CLI 附件语义。

仅资源加载阶段变化，未触及热路径，跳过分配基准。新增用例先失败再通过。类型检查、12 包离线构建和 84 项定向测试通过。

```sh
npm run check
npm run build:offline
node --expose-gc --test --test-concurrency=1 tests/resource-source-identity.test.ts tests/context-file-identity.test.ts tests/extension-loader-lazy-virtual-modules.test.ts tests/extension-loader-compiler-entry.test.ts tests/bundled-extensions.test.ts tests/project-trust-decisions.test.ts tests/project-trust-conflicts.test.ts tests/alpha-session-replacement.test.ts tests/source-invariants.test.ts
```
