# OpenCode automatic model selection

On 2026-12-09 both public model directories omitted the existing automatic default `kimi-k2.6`. Zen listed 116 models and Go listed 36. Both listed `kimi-k3` and `kimi-k3.1-pro`. The bundled Zen catalog contains the former, while the bundled Go catalog also contains the latter. [Zen directory](https://opencode.ai/zen/v1/models) · [Go directory](https://opencode.ai/zen/go/v1/models)

Startup and missing-model restoration now use `opencode/kimi-k3` and `opencode-go/kimi-k3.1-pro` when selecting the provider default. Explicit choices and locally available saved choices take priority. The change only updates two IDs at setup. The public directory check did not use credentials or submit an inference request.

Run `node --test tests/opencode-default-selection.test.ts`. The fixture runs the production resolver with real bundled model definitions and an isolated availability snapshot per provider.
