# 多轮协作验证

首批成员交接后，原有唤醒只强调读取结论和处理阻塞。主模型可以自行接手全部剩余工作。普通任务与 build 现在在系统说明及每轮交接消息中要求核对未完成范围，按需复用成员或继续组队，保留串行收尾、用户指令和去重。

本地脚本主模型通过真实交互入口派两名调查员，读取两份结论后根据提示再次派两人。一个用户请求产生两次交接、四次本地模拟服务请求、四份结论，结束时没有未完成任务。另测慢响应、停滞、verify、boost、explore 和 build 六种通知，仅 build 的正常交接附带后续分工提示。测试验证提示送达和调度能力，未测线上模型自行决定分工的概率。

复跑命令为 `node --experimental-strip-types --test --test-name-pattern="second round|round reminders" tests/swarm-preview.test.ts`。
