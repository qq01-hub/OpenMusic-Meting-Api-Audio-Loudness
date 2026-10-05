<div align="center">

# 🎵 [OpenMusic-Meting-Api-Audio-Loudness](https://github.com/qq01-hub/OpenMusic-Meting-Api-Audio-Loudness)

<p><strong>Meting-API 的音频响度分析辅助服务</strong></p>

<p>
  流式音频分析 · RMS 响度计算 · 峰值检测 · Redis 缓存 · Docker 部署
</p>

</div>

> 本项目是 [Meting-API](https://github.com/qq01-hub/Meting-API) 的辅助服务，负责分析音频 URL 并返回统一的 `gain` 与 `peak` 响度字段。

## 🚀 快速开始

### 前置依赖

| 依赖                                                 |   必填   | 说明                     |
| :--------------------------------------------------- | :------: | :----------------------- |
| Docker                                               |    是    | 推荐部署方式；需提前安装 |
| Docker Compose v2                                    |    是    | 一键启动应用与 Redis     |
| `curl`                                               |    是    | 仅远程一键部署需要       |
| [Meting-API](https://github.com/qq01-hub/Meting-API) |    是    | 提供歌曲音频直链         |
| Node.js `>=22`                                       | 源码部署 | Docker 部署无需单独安装  |

> Docker Compose 已内置 Redis 和 `ffmpeg`，Redis 使用华为云镜像 `swr.cn-north-4.myhuaweicloud.com/ddn-k8s/docker.io/redis:7-alpine`。Meting-API 作为上游服务使用，不包含在本项目镜像中。

### Docker 一键部署（推荐）

服务器安装 Docker、Docker Compose v2 和 `curl` 后，执行一条命令即可下载 Compose 配置、拉取最新镜像、启动服务并完成健康检查：

```bash
curl -fsSL https://raw.githubusercontent.com/qq01-hub/OpenMusic-Meting-Api-Audio-Loudness/main/install.sh | bash
```

默认安装目录：`/opt/meting-api-audio-loudness`  
默认服务地址：`http://localhost:3100`

> 一键部署不需要 Git。GHCR 镜像需要设置为公开；如果镜像为私有，请先执行 `docker login ghcr.nju.edu.cn`。

### Windows 一键部署

在 PowerShell 中执行：

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\deploy.ps1
```

## 📡 API

### `GET /analyze`

```text
http://localhost:3100/analyze?id=song-123&url=https%3A%2F%2Fexample.com%2Faudio.mp3
```

| 参数            | 必填 | 说明                                 |
| :-------------- | :--: | :----------------------------------- |
| `url`           |  ✅  | 音频 URL；完整 URL 必须进行 URL 编码 |
| `id` / `songId` |  —   | 歌曲 ID；传入后启用 Redis 缓存       |

响应示例：

```json
{
  "loudness": {
    "gain": -4.8,
    "peak": 0.733
  },
  "source": "url",
  "decoder": "ffmpeg",
  "cacheHit": false
}
```

> `url` 必须是歌曲音频直链，而不是 Meting-API 的接口地址；`gain` 为将歌曲调整到目标响度的增益修正值（默认目标 `-18 LUFS`），`peak` 为**原曲未经增益的 True Peak 线性值**（即采样得到的最大 True Peak 的线性值，不乘以增益），保留 4 位小数。URL 中如果包含 `&`，请先对完整 URL 进行编码。

## ⚙️ 配置项

| 环境变量                     |   默认值   | 说明                                                     |
| :--------------------------- | :--------: | :------------------------------------------------------- |
| `PORT`                       |   `3100`   | 服务端口                                                 |
| `IMAGE_TAG`                  |  `latest`  | Docker 镜像标签                                          |
| `MAX_DOWNLOAD_BYTES`         | `67108864` | 单个音频最大下载大小（字节）                             |
| `REQUEST_TIMEOUT_MS`         |  `30000`   | 音频请求超时时间（毫秒）                                 |
| `ANALYSIS_DURATION_SECONDS`  |    `5`     | 每段分析长度；默认取第 20–25、60–65、120–125 秒          |
| `ANALYSIS_CONCURRENCY`       |    `10`    | 同时运行的 ffmpeg 数量；按 CPU 核数调整，2C2G 建议降到 2 |
| `ANALYSIS_QUEUE_LIMIT`       |    `32`    | 等待分析的最大任务数；超出返回 HTTP 429                  |
| `ANALYSIS_QUEUE_TIMEOUT_MS`  |  `15000`   | 排队最长等待时间；超出返回 HTTP 429                      |
| `CACHE_OPERATION_TIMEOUT_MS` |   `500`    | Redis 单次读写超时；超时自动降级到直分析                 |
| `TARGET_LUFS`                |   `-18`    | 统一响度目标；`gain` 为达到该目标所需的修正值            |

直链分析取三个时间段的 LUFS 中位数计算 `gain`，以三段 True Peak 的最大值（未经增益）作为 `peak`。短歌会根据 FFmpeg 能读取到的时长调整取样位置；不足 25 秒时改为分析整首。若音源不提供时长，仍尝试固定位置，并忽略无有效音频的片段。多个片段需要多次音源跳转，可能增加分析耗时；结果仍是**采样估计**，而非整曲响度。缓冲区和音频流分析接口保留单段分析。

> **关于与 QQ 音乐「音量适配」的关系**：逆向报告指出 QQ 音乐 PC 端使用 ReplayGain/R128 相关处理，计算中存在 `-18 dB` 参考常量。本服务受此启发，将默认目标设为 `-18 LUFS`，但不能据此认定两者标尺或增益算法等价。本实现使用三段采样估计，而非精确复刻；QQ 音乐 `method 0 / 6` 的参数绑定及限幅分支尚未动态验证。本服务返回 FFmpeg 测得的原曲 True Peak，不能认定它等同于 QQ 音乐元数据中的 ReplayGain peak。如需不同目标，可通过 `TARGET_LUFS` 调整。

响度缓存当前使用 `meting:loudness:v5:` 前缀，之前版本缓存不会被读取。

健康检查：`http://localhost:3100/healthz`

## 🧪 源码运行

```powershell
npm install
npm start
```

## 📄 许可证

本项目为 [Meting-API](https://github.com/qq01-hub/Meting-API) 提供音频响度分析辅助能力。
