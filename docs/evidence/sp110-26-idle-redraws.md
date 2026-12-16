# SP110-26 · 空闲唤醒和状态栏

Windows x64，Node 26.13.0，对照 `eb65d31e8`。[默认状态栏](../../packages/statusline/README.md#responsive-fitting)每 30 秒查询 Git，并在结果返回前要求重绘。时钟被删去、同一分钟或输入已更新时仍然触发。旧实现同分钟干净仓库断言失败。

## 生产路径

扩展在 session_start 或切换分支时安装页脚，保留配置的 branch 和 time 开关。渲染经过段落构建和 Powerline 宽度裁剪后，页脚只记录真正显示的分钟。轮询 → UI.requestRender → Alt 布局、差分和光标 → ProcessTerminal.writeFrame。原有 Git 轮询频率、分支通知、结果变化和工具事件刷新保留。时钟只在显示分钟改变时要求重绘。两项都未配置时不建定时器。切换时旧回调检查归属，dispose 清定时器及观察者。

[模拟时钟](../../tests/tui-idle-redraws.test.ts)覆盖同分钟、跨分钟、单行删段、独立时钟行过窄、恢复、用户先行输入、分支变化、Git 状态变化、替换和关闭。WorkingStatusIndicator 在 agent_start 后每 80 ms 更新，模拟 2 秒共 25 次。切换静态帧及销毁后为零。InteractiveMode 在 agent_end 等路径清除工作提示，子代理计时由运行中的任务持有。保留动画频率。未检测外部自定义扩展或桌面输入法的预编辑。

## Windows ConPTY

[CLI 探针](../../scripts/bench/tui-responsiveness.mjs)使用独立目录、离线提供商、真实打包入口和 headless xterm。预载只记录请求、合成和终端提交次数，不保存文字。在第 5 到 67 秒之间观察，之后输入已提交的中文字符，清空草稿并验证正常退出、模型调用零次。最初在外层工作树测试时，两种宽度的请求数各有一轮达 3，调用栈均含 statusline，不能把额外一次归因于时钟。最终使用隔离 Git 仓库固定变化源。

- 80 列时钟被挤出，62 秒内请求/合成/提交 2/2/0 → 0/0/0。原版多做布局，没有因此额外写屏。
- 180 列时钟显示，2/2/1 → 1/1/1。保留分钟变更的画面。
- 扩展关闭时为 0/0/0。窄屏及宽屏各一次正式对照，中文回显 15.32/15.85 → 14.12/14.46 ms，关闭扩展 15.27 ms。单次值不作为提速结论。 直接输入测试不能代表 Windows IME 候选窗和拼音组合行为。

## 分配及输出对照

[确定性驱动](../../scripts/bench/tui-statusline-idle.mjs)模拟 30 秒时钟或主动绘制，每组先主动绘制 1,000 次，再测 2,000 步。父版、候选、候选、父版交替加载同机离线构建，各跑计时和采样，另逐步与强制重画对照，三组全序列哈希一致。每轮关闭后定时器、页脚弱引用均已回收。

- 主动绘制均 2,000 次，首帧 0.023 → 0.024–0.028 ms，P95 0.012 → 0.010–0.014，CPU 15–16 → 16 ms，采样 7.4 → 7.6 kB/步，首位 sanitizeTerminalText。计时轮 GC 均 3，峰值堆均约 17.9 MB，受控 GC 后增量 145–155 → 155–157 kB。初测先跑隐藏组造成两版实际预热次数不同，主动采样差距达约 10%，改为主动组先测。
- 可见时钟 2,000 → 1,000 次，首帧 0.066–0.071 → 0.079 ms，P95 0.018–0.020 → 0.014–0.016，CPU 16–31 → 16–32 ms，采样 9.7 → 6.1–6.4 kB/步，首位 sanitizeTerminalText 或 ansiStyle。GC 4 → 3，峰值堆 18.13 → 18.17 MB，受控 GC 后增量 376 → 372 kB。
- 过窄时钟 2,000 → 0 次，首帧 0.025–0.027 → 0.0006 ms，P95 0.011 → 0.0001，CPU 16–31 → 0–16 ms，采样 6.4 → 0.37–0.45 kB/步，首位从 sanitizeTerminalText 变为计时。GC 3 → 0，峰值堆 18.1 → 14.6 MB，受控 GC 后增量 29 → 4 或 207 kB，后一轮偏高。短测 CPU 计数精度有限。
- 无新增逐帧回调、Promise、控制器、包装、数组、整帧复制或池。保留已有配置装载、Git 异步轮询、时间格式化、布局数组和样式字符串。备用屏 2,000 帧 P95 0.045 → 0.048 ms，10,934 → 11,094 B/帧，峰值 RSS 108.8 → 110.7 MB。写队列 20,000 帧 123 → 121 B/帧。阻塞回放一写一意图，冲刷和中止后帧引用清零。三组增长流各 150 帧 P95 0.235/0.544/0.513 → 0.218/0.556/0.524 ms，末帧哈希匹配。

## 复跑

`npm run check`、`npm run build:offline` 和 272 项测试通过。另见[备用屏、队列和增长流命令](sp110-20-render-backoff.md)。

```powershell
node --test tests/tui-idle-redraws.test.ts tests/statusline-host-compatibility.test.ts tests/source-invariants.test.ts
node --expose-gc scripts/bench/tui-statusline-idle.mjs
node --expose-gc scripts/bench/tui-statusline-idle.mjs --sample
node scripts/bench/tui-responsiveness.mjs --idle
node scripts/bench/tui-responsiveness.mjs --idle --bundled
node scripts/bench/tui-responsiveness.mjs --idle --bundled --wide
```
