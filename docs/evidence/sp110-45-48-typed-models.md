# SP110-45–48 · 分类、图片与聊天目录隔离

在 `4037fd28a` 的 `models.json` 只声明分类和图片模型，两者都进入聊天列表。三种模型同名时，聊天鉴权还读到了分类条目的 `x-kind`。按 [Pi #13224](https://github.com/earendil-works/pi/pull/13224) 和 [#13222](https://github.com/earendil-works/pi/pull/13222) 适配本地模型组合、凭据与 ImagesModels。

## 配置和调用

在提供商的 `models` 中，省略 `type` 或指定 `chat` 表示聊天。`input` 含 `image` 的聊天模型仍然只在聊天目录中。自定义分类和图片模型应明确指定 API 和模型或提供商的 `baseUrl`。示例使用本地 llama.cpp 以及已有 OpenRouter 目录。

```json
{
  "providers": {
    "local": {
      "baseUrl": "http://127.0.0.1:8080/v1",
      "models": [
        { "type": "classifier", "id": "local-model", "api": "llama-cpp-classify", "contextWindow": 4096 }
      ]
    },
    "openrouter": {
      "models": [
        { "type": "image", "id": "my-image-model", "api": "openrouter-images",
          "baseUrl": "https://openrouter.ai/api/v1", "output": ["image"] }
      ]
    }
  }
}
```

替换示例 ID，按提供商配置凭据。`modelOverrides`、`classifierModelOverrides` 和 `imageModelOverrides` 各自按 ID 覆盖。请求头按提供商、当前类型的模型、显式请求逐层应用。扩展可经 `ctx.modelRegistry` 或 SDK 的 `ModelRuntime` 调用。`getClassifierModels` 和 `getImageModels` 接受可选提供商 ID。`getImageModel(provider, id)` 的结果传给 `generateImages(model, { input })`。分类示例如下。

```ts
const registry = ctx.modelRegistry;
const model = registry.getClassifierModel("cloudflare-workers-ai", "@cf/cloudflare/clef-2");
if (model) {
    const result = await registry.classify(model, {
        state: { text: "我的订单何时送达？" },
        questions: { delivery: { type: "bool", instructions: "是否在询问配送？", criteria: { true: "是", false: "否" } } }
    });
    if (result.stopReason === "stop") console.log(result.answers.delivery);
}
```

[Cloudflare Clef 2](https://developers.cloudflare.com/workers-ai/models/clef-2/) 使用 Workers AI 账户 ID 和 API key，目录上下文 65,536，最多 32 张图片。其他分类适配器为 `typesafe-system-one`、`openai-decisions` 和 `llama-cpp-classify`。不自动注册聊天工具。缺少用量时保留 `undefined`。

## 验证

`npm run check`、`npm run build:offline`（12/12）及 228 个相关测试通过。重跑专项用 `node --test tests/typed-model-catalog.test.ts`。12 个用例覆盖原生目录刷新和继承、响应中断、请求头大小写覆盖顺序、覆盖定价、网络异常重试、同名鉴权、类型校验、两个目录同步更新及移除、取消、跨请求分词隔离和实际发送参数。注入 fetch 检查 URL、请求头、UTF-8 请求体字节、429 后一次重试、504 零重试、拒答用量和图片输出。32 张图片可组包，33 张发送前拒绝。未调用付费端点，未验证账号权限、服务可用性或判断质量。

仅涉及模型组合与独立非流式请求，不改变逐帧、逐增量和工具进度热路径，执行源码约束，跳过分配基准。
