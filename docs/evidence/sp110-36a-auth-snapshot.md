# SP110-36a 凭据状态查询

在 `ca70e972f` 上复现 [#13088](https://github.com/earendil-works/pi/pull/13088) 的并发读取问题。模拟同时支持 API key 和 OAuth 的提供商，第一次读返回空快照，期间完成一次模拟登录。没有专门 check 回调时，`checkAuth` 和 `getAvailable` 再次调用通用认证解析，分别读取两次并触发一次不必要的 OAuth 刷新。

两条状态路径现在复用已有 API key 解析器，传入首次快照并检查取消。两条回归用例修复后各读取一次、刷新零次，后续状态查询识别 OAuth，下一次请求认证正常刷新一次。验证存储值、原始错误和读取期间取消。只涉及状态查询，未更改消息增量或渲染热路径。使用合成凭据，未访问账号。Windows、Node 26.13.0 类型检查、12 包离线构建及 63 项定向测试通过。会话退出时等待写入另见 SP110-36b。

```sh
npm run check
npm run build:offline
node --expose-gc --test --test-concurrency=1 tests/oauth-refresh-transactions.test.ts tests/model-only-credential.test.ts tests/radius-oauth-lifecycle.test.ts tests/provider-contract/openai-codex-auth-diagnostics.contract.test.ts tests/model-runtime-benchmark.test.ts tests/source-invariants.test.ts
```
