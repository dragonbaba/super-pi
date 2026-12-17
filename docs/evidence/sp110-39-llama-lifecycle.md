# SP110-39 llama.cpp 休眠、卸载与请求体

基线 `c5b131bd9`。对照 [Pi #12992](https://github.com/earendil-works/pi/pull/12992)、[#12994](https://github.com/earendil-works/pi/pull/12994) 和 [llama.cpp 模板能力](https://github.com/ggml-org/llama.cpp/pull/31271)。真实本地路由加载模型后提供 `off / low / medium / xhigh`。休眠和卸载后 Super Pi 只剩 `off`，卸载时把 8,192 的窗口显示为 128,000。

休眠时读取不自动加载的模板属性。对可自动加载的已卸载 preset 不逐个查询，仅复用相同推理 URL 和 ID 的元数据。属性请求失败保留已知档位，成功报告无能力则清除。窗口依次取运行时、显式启动参数、历史有效窗口和训练元数据。旧版本的默认 128,000 无法与同值实际窗口区分，有明确训练元数据时优先采用后者。draft 归属仍按当前目录重建。

## Windows 本机实测

- Node 26.13.0，校验官方 [b13414 Windows CPU](https://github.com/ggml-org/llama.cpp/releases/tag/b13414) 包和 [stories260K](https://huggingface.co/ggml-org/models-moved/blob/7ae2acaf51ef0706af00804d8fdd6ae9e70829ae/tinyllamas/stories260K.gguf) 的 SHA-256。独立临时目录、回环地址、单模型 preset、自定义 Jinja 模板按 low、medium、xhigh 输出不同标记。原模型仅报告 128 的窗口，首次四次请求均在预算检查被拒绝，未发出。仅在本次启动的服务端设 `ctx-size = 8192`、`override-kv = llama.context_length=int:8192`，客户端保护不变。测试协议，不评估长上下文、回答质量或推理效果。
- 候选离线构建产物通过 `createModels` 注册原生 provider，依次刷新未加载、加载、空闲休眠、卸载、自动重载。初次未加载仅有 off。发现后四个选项和 8,192 窗口在后三种状态保持一致。查询没有唤醒或加载模型。
- 在实际 HTTP 发送边界检查 `chat_template_kwargs`。low、medium、xhigh 都显式启用并携带对应档位。off 仅传 `enable_thinking=false`。卸载后再用 xhigh 成功自动重载。五次请求均为 HTTP 200，顶层没有 effort，输出限 2 个 token，五次均因长度停止。未使用真实账号。
- 离线用例检查加载和卸载前后 12 个序列化请求，包括 none、旧开关、无能力、档位收敛。另测同名跨服务器、失败和重新发现、draft、窗口和缓存。类型检查、12 包构建和 113 项测试通过。仅改目录刷新、列表打开和元数据解析，不改逐帧或逐事件热路径。

```sh
npm run check
npm run build:offline
node --expose-gc --test --test-concurrency=1 tests/llama-template.test.ts tests/model-resolution-compat.test.ts tests/bundled-extensions.test.ts tests/model-catalog-merge.test.ts tests/model-profile.test.ts tests/model-capability-context.test.ts tests/provider-contract/model-capability-*.test.ts tests/sampling-params.test.ts tests/source-invariants.test.ts
llama-server --host 127.0.0.1 --port <free-port> --models-preset <fixture.ini> --no-webui --models-autoload
```

复测时在 preset 指定本地模型、上述窗口和模板、`sleep-idle-seconds = 3`。通过 `/models/load` 加载，发送四个档位，空闲至 sleeping 后查询，再通过 `/models/unload` 卸载并发起 xhigh 请求。
