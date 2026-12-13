# 视频片段验证

基线 `984752aae` 对有视频轨的录屏只能报告轨道信息。[视频片段](../codemode.md#视频片段)通过受限文件描述符读取，在同一个经校验的文件版本中按容器时间轴提取 PNG 与可选音轨。帧索引、实际时间戳和字节数由编码数据与同批包的帧清单校验。输入仍限制为文件描述符。

## 合成样本

Windows，Node 26.13.0，FFmpeg 8.1.1，未连接模型服务。

- 30 fps、时间基 1/1000 的 MKV 在初次按时间向下取整时，[0.2, 0.7) 只取出 10 帧。按源时钟半个刻度修正分组后取到 15 帧。采样仍严格局限于左闭右开区间。另测 30 fps 的 [0, 0.533333) 实得 16 帧，增加 1 微秒即拒绝。半秒 34 和 36 fps 分别为 17 和 18 个采样位，均在解码前拒绝。
- 容器起点 3 秒的双音轨 MKV，取 [0.1, 0.6) 得 15 帧。首轨实际从 0.2 秒开始，提供 0.4 秒音频。另选第二轨从 0.1 秒开始，提供 0.5 秒音频。32 fps 的 16 个采样位仅有 15 帧。真实 MXC 禁网只读和沙箱读写都验证了首轨偏移和帧数，产物归零。
- 无声 1920×1080 可变帧率样本仅在 0、0.1、0.4、0.8 秒有画面，结果为四张 640×360 图片。空区间得到零帧。另用左右红蓝 MP4 验证旋转 90° 后裁剪的 47×37 像素区域颜色与方向，并拒绝显示范围外的裁剪。
- 离线 AgentSession 使用真实注册工具和 CodeMode，未展示时脚本拿不到图像或音频字节。父文本预算压到 256 token 后，时间表仍出现在恢复提示、图片清单和实际构造的 Astra 请求中，15 张图片和 1 段音频保留。重复展示和超额读取无法追加残缺组。禁用图片时仍能按需提取声音。未测线上视频理解或服务端视频工具。

## 回归与资源

`npm run check`、`npm run build:offline` 12/12 包通过。24 个文件 472 项通过，3 项 POSIX 或 Linux 专用测试在 Windows 跳过。以下命令启用实际解码与 MXC 用例。

```powershell
$env:SUPERPI_MXC_LIVE="1"
$env:SUPERPI_MEDIA_LIVE="1"
node --expose-gc --test tests/read-media-decoder.test.ts tests/read-media.test.ts tests/codemode-session.test.ts tests/codemode-hot-paths.test.ts tests/codemode-r2-display.test.ts tests/source-invariants.test.ts tests/request-image-budget.test.ts
node --expose-gc scripts/bench/codemode-r2-retention.ts
```

普通 CodeMode 生命周期基准，基线和候选各运行一次。两边 70 次子调用、26 次保存，峰值 256 个展示块，5/5 个 worker 退出，GC 后跟踪对象均保留 0/1,400。CPU 1,610 → 1,672 ms，峰值 RSS 217,020 → 216,360 KiB，结束堆 51,639,728 → 51,984,256 字节，宿主采样分配 38,388,496 → 38,293,480 字节，首位均为 slice。此基准不含视频解码。展示时使用同步计数，媒体清单仅在图片结果完成时建立。单次数据不足以判断性能趋势。
