# SP110-36b 会话切换和退出时的凭据写入

在 `5d50f1040` 上核对 [#13085](https://github.com/earendil-works/pi/pull/13085) 与 [#13088](https://github.com/earendil-works/pi/pull/13088)。交互、RPC、打印模式正常退出都会等待会话宿主清理。OAuth 轮换开始后有独立截止时间，调用方取消可以先返回。用临时文件和合成提供商暂停轮换，在当前、已替换、已丢弃、连续复用和外部借用五种情形中，宿主均提前完成退出。确认存在退出窗口，未观察到真实账号丢失。

- 会话宿主切换成功后才退休被替换的实例，丢弃候选时也处理独立实例。相邻会话可复用同一个实例。工厂自行构造服务时默认转交所有权，不能再次返回已经退休的实例。`createAgentSessionServices` 接收的外部实例标记为 `borrowedModelRuntime`，宿主只等已开始的写入，最后由调用方负责关闭。
- 退休取消鉴权和目录刷新，已开始轮换的独立事务继续。存储层在成功或失败后释放计数，宿主在正常退出及清理失败时都等当前和历史写入结算。保留原操作错误。复查时模拟外借存储一直挂起，旧实现无法完成退出。现给最后一次等待保留 30 秒，覆盖正常的 15 秒 OAuth 轮换上限并留出写入时间。超时拒绝退出 Promise，持久化状态未确认，不取消底层写入。隔离计数器避免挂起事务通过等待回调保留宿主。用虚拟计时器验证超时及重复关闭。
- 五种情形均验证退出等待、下一实例读回轮换值且仅刷新一次。另验目录取消、并发删除失败、下一次写入和保留原始关闭错误。Windows、Node 26.13.0 类型检查、12 包离线构建、104 项定向测试通过。仅涉及请求准备和会话生命周期，不改逐事件、逐帧热路径。未访问真实账号。

```sh
npm run check
npm run build:offline
node --expose-gc --test --test-concurrency=1 tests/oauth-refresh-transactions.test.ts tests/alpha-runtime-dispose.test.ts tests/alpha-lifecycle.test.ts tests/session-lease-lifecycle.test.ts tests/session-execution-profile.test.ts tests/model-catalog-pricing-runtime.test.ts tests/model-only-credential.test.ts tests/radius-oauth-lifecycle.test.ts tests/provider-contract/openai-codex-auth-diagnostics.contract.test.ts tests/model-runtime-benchmark.test.ts tests/source-invariants.test.ts
```
