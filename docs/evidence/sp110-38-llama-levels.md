# SP110-38 llama.cpp 推理档位

`034458ebc` 上的本地提供商把推理固定为关闭。离线模拟八个已加载模型，包括显式档位、仅开关、旧模板、未知值和失败响应。修复前全部只展示 `off`。对照 [llama.cpp #31271](https://github.com/ggml-org/llama.cpp/pull/31271)、[Pi #12992](https://github.com/earendil-works/pi/pull/12992) 和 [#12994](https://github.com/earendil-works/pi/pull/12994)。

刷新时对已加载模型请求 `/props?model=…&autoload=false`。每次刷新最多并行四个查询，按原目录顺序发布。只持久化能力映射，不保存原始聊天模板。支持 `minimal / low / medium / high / xhigh / max` 中模板明确上报的档位。关闭时仅在模板声明 `none` 时映射该值。旧模板只识别 `enable_thinking` 时提供 `off / medium`。没有证据时保留关闭。直接采用本地模板参数机制，避免只发顶层 effort。

八个样本对应的选择器断言全部通过。验证带特殊字符的模型名、单模型 HTTP 失败、离线恢复、中止，以及旧请求在新目录发布后才完成的情形。旧结果没有覆盖注册表或存储。Windows、Node 26.13.0 类型检查、12 包离线构建与 110 项定向测试通过。仅在目录刷新时查询，不涉及流式或渲染热路径。本项使用本地模拟响应。最终请求体、休眠、卸载和真实服务另见 SP110-39。

```sh
npm run check
npm run build:offline
node --expose-gc --test --test-concurrency=1 tests/llama-template.test.ts tests/model-resolution-compat.test.ts tests/bundled-extensions.test.ts tests/model-catalog-merge.test.ts tests/model-profile.test.ts tests/model-capability-context.test.ts tests/provider-contract/model-capability-*.test.ts tests/sampling-params.test.ts tests/source-invariants.test.ts
```
