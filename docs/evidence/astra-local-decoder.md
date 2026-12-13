# 本地录音解码与轨道探测

此记录对应音频解码阶段。视频轨后续支持见[视频片段验证](astra-timed-frames.md)。

在 `038d1bbeb` 上，`read_media` 对 FLAC 等文件仅报告文件头，`clip` 提示需要解码器。新增可选本地解码后，输入只来自经过授权的文件描述符。探测会移动读取位置，复用同一描述符的初次实验中 12 个样本全部无法再次打开。现保留第一个句柄，解码前另开句柄并核对同一文件的身份、长度和纳秒时间戳。解码完成后再次核对。程序从工作区之外的 PATH 安装目录查找。

## 验证

- Windows、Node 26.13.0、FFmpeg 8.1.1。源代码与离线构建产物均识别 12 个合成样本。截取 [0.05, 0.15) 时，AAC、FLAC、M4A、带与不带 ID3 的 MP3、Ogg 均输出 1,600 个样本，含 WAV 头 3,244 字节。原生 WAV 保留 44.1 kHz 和 4,410 个样本。AVI、MKV、MOV、MP4、WebM 可探测视频轨，当时拒绝视频片段。
- 可复跑的真实工具用例另生成 6 个文件，验证 [0.25, 0.5) 的长度、16 kHz 采样率和频率。双音轨 MKA 选择索引 1，测得与 1,200 Hz 相符的过零次数。真实 MXC 禁网只读与沙箱读写模式均提取 600 Hz FLAC，检查样本数、过零次数及产物释放。
- 模拟进程验证工作区程序排除、输入协议、文件变化、取消、输出超限、重试恢复、缩短的实际区间、空 PATH 与无工具时原生 WAV 可用。模拟测试无法证明系统级隔离。
- `npm run check`、`npm run build:offline` 12/12 包通过。24 个测试文件中 469 项通过，Windows 跳过 POSIX FIFO、procfs 和 Unix 进程测试共 3 项。仅显式工具调用和安装路径查找发生变更，不涉及逐增量、渲染或进度热路径。

在具备 MXC、ffprobe 和带 `fd` 协议的 FFmpeg 的 Windows 主机上复跑核心验证。未设置环境变量时真实工具用例按条件跳过。

```powershell
$env:SUPERPI_MEDIA_LIVE="1"
$env:SUPERPI_MXC_LIVE="1"
node --expose-gc --test tests/read-media-decoder.test.ts tests/read-media.test.ts tests/tools-manager.test.ts tests/fd-completion-pattern.test.ts
```

不涉及线上订阅请求。压缩音频按解码后采样点计时，声道合并会损失空间信息。时长和轨道起点依赖容器元数据，无法保证每种编码的首尾填充和视频时间轴一致。
