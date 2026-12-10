# llama.cpp 模糊选模与 draft 归属

一个可自动加载的 qwen3.8-main preset 指定了已加载的 vendor/qwen3.8-draft。原 CLI 在两个匹配项之间按 ID 排序，选择了 draft 的 q4 缓存。目录现在从 preset 的显式 --hf-repo-draft 参数解析归属，/llama 展示该归属。同一提供商的可选主模型也匹配时，模糊选择优先主模型。完整 draft ID、只命中 draft 的查询、主模型不可用和标签不匹配均保留原有行为。

Windows 离线夹具通过真实 llama provider 目录和 CLI 解析器复现。修复后执行 `node --test tests/model-resolution-compat.test.ts tests/bundled-extensions.test.ts`，17/17 通过；类型检查和 12 个包的离线构建通过。验证使用合成 router 目录，未启动真实模型。目录分类只在刷新和打开模型列表时执行，不改变流式、输入或每帧渲染路径。
