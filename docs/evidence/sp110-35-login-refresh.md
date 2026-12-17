# SP110-35 登录后的目录刷新

在 `ea3747794` 复现 [#13088](https://github.com/earendil-works/pi/pull/13088)。登录后挂起目录刷新，替换会话再让旧任务以 aborted 返回。旧回调在新会话各产生一次超时警告、提供商计数更新、页脚失效和重绘。单独调用真实 InteractiveMode 注册的失效回调时，旧控制器没有取消。

会话失效先结束认证代次，取消刷新和登录对话框。成功和异常回调在更新界面前核对会话、控制器、认证代次和界面生命周期。只有等待中的控制器触发 15 秒截止时间才报告超时。普通取消保持安静，当前目录的错误和异常仍会显示。只更改登录及会话生命周期，不涉及逐帧、进度或输出热路径。

两个回归用例在基线失败。修复后旧结果的四项副作用均为零，旧异常无提示。下一次刷新先启动、旧任务后结束时，新控制器和计时器仍在，完成后均清空。分别直接触发超时处理函数后返回和抛错，核实提示和下一次正常刷新。Windows、Node 26.13.0 类型检查、12 包离线构建及 219 项定向测试通过。使用本地会话、模拟目录和登录对话框，未发起真实登录或验证 OAuth 刷新持久化，后者归入 SP110-36。

```sh
npm run check
npm run build:offline
node --expose-gc --test --test-concurrency=1 tests/tui-async-owner-closeout.test.ts tests/tui-retained-session-rebuild.test.ts tests/login-url-copy.test.ts tests/alpha-runtime-dispose.test.ts tests/agent-settled-aborted.test.ts tests/tui-frame-hot-paths.test.ts tests/tui-final-unmount-cache-owners.test.ts tests/source-invariants.test.ts
```
