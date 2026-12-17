# VideoSlicer Web

纯前端视频切片工具，部署在 GitHub Pages：**https://deeps-touch.github.io/videoslicer/**

## 特点

- **不上传文件**：视频只在你的浏览器里处理，不经过任何服务器
- **场景检测 / 固定时长**：两种切点算法，可在时间轴上预览、手动增删切点
- **裁切字幕**：底部裁切 + 目标比例（16:9 / 9:16 / 4:3 / 1:1）
- **明暗主题**：右上角切换

## 关于"调用显卡 / CPU"

- 现代浏览器提供 **WebCodecs**，Chrome / Edge 可用 GPU 硬件编码（`avc1` / `vp9` / `av1`）。
- 当前版本的导出走 **MediaRecorder + canvas.captureStream()**：
  - 优点：兼容性最好、能保留音频、输出 mp4(H.264) 或 webm；
  - 编码由浏览器底层完成，Windows 上通常走系统硬件编码器（NVENC / QSV / Media Foundation），即"显卡编码"。
- 场景检测（抽帧 + 像素差异）在 **CPU** 上用 JS 计算。
- 因为 MediaRecorder 是"实时录制"，导出一段 10 秒的视频大约要花 10 秒，这是纯前端方案的固有限制。

## 与本地 exe 版的差别

| 能力 | 本地 exe | 网页版 |
|---|---|---|
| 切点算法 | 5 种 + 可插拔模型 | 2 种（场景 / 固定时长） |
| 导出速度 | 快（非实时，GPU 直编） | 实时（录多久算多久） |
| 精确帧边界 | 帧级精确，无残帧 | 由录制精度决定 |
| 码率 / 编码预设 | 完整控制 | 简化（画质滑杆） |
| 插件模型 | 支持 | 不支持 |

需要专业控制请用本地 exe。

## 本地预览

```bash
cd web
python -m http.server 8000
# 浏览器打开 http://localhost:8000
```

不能直接双击 index.html —— 浏览器对 `file://` 下的部分 API 有限制。
