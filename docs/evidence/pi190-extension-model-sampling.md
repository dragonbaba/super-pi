# 扩展模型采样配置类型

用公开的 ProviderConfig 声明模型配置并注册到 ModelRuntime。修复前，类型检查报 TS2353；同一用例直接执行时，默认参数及 high 级参数均到达最终模型。扩展公开接口缺少 samplingParams 和 samplingParamsByThinkingLevel 两个运行时已有的可选字段。

公开类型与运行时组成器现在复用 ProviderModelConfig，删除重复的模型字段列表。既有 compat 保持原类型，当前注册契约没有上游独立 classifier 模型入口。修改仅涉及类型，运行时代码路径与分配不变。

在 Windows 执行 `npm run check`、`npm run build:offline`、`node --test tests/model-profile.test.ts`，类型检查通过，12/12 个包构建完成，模型测试 15/15 通过。
