<p align="center">
  <img src="src/renderer/logo.svg" alt="bili-rechat" width="112" height="112">
</p>

<h1 align="center">bili-rechat</h1>

<div align="center">
  <p><strong>哔哩哔哩直播弹幕桌面应用</strong></p>
  <p><em>开箱即用的直播控制台与透明弹幕层</em></p>

  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/%E8%AE%B8%E5%8F%AF%E8%AF%81-MIT-blue.svg?style=flat" alt="MIT 许可证"></a>
    <img src="https://img.shields.io/badge/%E5%B9%B3%E5%8F%B0-Windows%2010%20%2F%2011-0078D6?style=flat" alt="Windows 10 / 11">
    <img src="https://img.shields.io/badge/%E7%89%88%E6%9C%AC-v1.0.0-34D399?style=flat" alt="v1.0.0">
    <a href='https://discord.gg/B7Bph8p8Kv'><img src='https://img.shields.io/badge/Discord-invite-5865F2?style=flat&logo=discord&logoColor=white&labelColor=23272A' alt='Discord Server' /></a>
  </p>
</div>

---

程序在本机运行。双击 `start.exe` 会自动完成启动准备并打开控制台。本应用的配置、缓存和临时文件默认都在 `start.exe` 同级的 `electron_data` 里；rechat 的配置、数据和日志仍按它自己的默认行为放在 rechat 可执行文件同级。

## 从源码构建

需要 Node.js 26.14.0 和 pnpm 12.31.0。

```powershell
pnpm install
pnpm package
pnpm dist
```

结果在 `release/`：`win-unpacked/start.exe` 是可直接运行的目录版，`bili-rechat-1.0.0-win-x64.zip` 是压缩包。构建只生成应用自身，不包含 `bili-rechat.exe`。`pnpm test` 运行测试，`pnpm e2e` 运行端到端测试（需要先打包并准备好 `bili-rechat.exe`）。

### 数据目录

| 位置 | 内容 |
|---|---|
| `electron_data/logs/` | `companion.log`（应用日志）、`rechat.stdout.log`（rechat 标准输出）、`rechat-init.stdout.log`（配置初始化输出） |
| `electron_data/cache/`、`tmp/` | 本应用的优选缓存与临时文件 |
| `electron_data/session/`、`crash/` | 浏览器会话与崩溃转储 |
| `electron_data/settings.json` | 窗口位置与置顶状态 |

rechat 的 `config.toml`、`data/` 和 `logs/` 采用它自己的默认行为，位于 `bili-rechat.exe` 同级，不属于 `electron_data`。

## 启动参数与环境变量

| 参数 | 环境变量 | 用途 |
|---|---|---|
| `rechat-bin=<路径>` | `BILI_RECHAT_BIN` | rechat 可执行文件；未指定时依次查找同级的 `live-rechat.exe`、`bili-rechat.exe` |
| `data-folder=<目录>` | `BILI_RECHAT_DATA_FOLDER` | 覆盖本应用默认的 `electron_data` 数据目录；不影响 rechat 的配置与数据位置 |
| `code=<身份码>` | `BILI_RECHAT_CODE` | 哔哩哔哩直播开放平台身份码 |

参数也可以写成 `--key=value`；`RECHAT_BIN`、`DATA_FOLDER`、`CODE` 可作为环境变量别名。路径按 `start.exe` 所在目录解析，命令行优先于环境变量。

其他环境变量：`BILI_RECHAT_SKIP_SPEEDTEST=1` 跳过本次测速；`BILI_RECHAT_SPEEDTEST_TIMEOUT_MS` 调整测速超时（默认 8000 毫秒）；`BILI_RECHAT_CONSOLE=1` 让打包版同时把日志写到标准输出。

## 连接与隐私

- 应用的中继与 rechat 控制面板都只监听 `127.0.0.1`，不会暴露到局域网。中继使用随机端口，所有路由都要求本次运行生成的随机令牌。
- 身份码与签名中继令牌保存在 rechat 可执行文件同级的 `config.toml`，请勿分享该文件。应用自身不发送遥测。

## 已知限制

- 仅支持 Windows 10 / 11 x64。构建未签名，首次运行可能触发 SmartScreen 提示。
- rechat 的可执行文件目录需要可写，它的配置、数据和日志按默认行为保存在该目录。
- 优选测速最长等待 8 秒，超时会静默回退到缓存或系统 DNS。测速期间启动窗口只显示“正在启动中…”，不会阻止启动。
- 弹幕层标题栏的隐藏状态不跨窗口保留，每次打开默认常显示；再次启动应用只聚焦已有窗口，不会应用新的身份码。

## 更新与故障恢复

退出应用后替换 `start.exe` 与 `resources/`，保留 `electron_data` 以及 `bili-rechat.exe` 同级的配置、数据和日志。卸载时退出应用并删除程序目录即可。

| 遇到的情况 | 可以这样处理 |
|---|---|
| 启动停在“正在启动中…”或提示失败 | 测速阶段最多等待约 8 秒；持续失败时点“打开日志”，查看 `electron_data/logs/` 与 `bili-rechat.exe` 同级的 `logs/` |
| 提示找不到 rechat 程序 | 把 `bili-rechat.exe`（或 `live-rechat.exe`）放到 `start.exe` 同级，或用 `rechat-bin` 指定路径 |
| 身份码不生效或官方身份码连接失败 | 确认启动时带了 `code`、直播已开始且网络可用，并检查 rechat 同级 `config.toml` 的 `[sources.bilibili]` |
| 弹幕窗口看不到标题栏 | 标题栏曾被隐藏时，把鼠标移到窗口最上沿；显示后点“固定显示标题栏”可恢复常显示 |
| 优选太慢或处于离线环境 | 设置 `BILI_RECHAT_SKIP_SPEEDTEST=1` 后重启 |
| 想重新生成配置 | 删除 rechat 同级的 `config.toml` 后重启，rechat 会生成默认配置，应用再写入签名配置 |

## 致谢

- [live-rechat](https://github.com/ohmykreee/live-rechat)：直播与弹幕能力来源。
- [XIU2/CloudflareSpeedTest](https://github.com/XIU2/CloudflareSpeedTest)：Cloudflare 边缘 IP 优选。

## 许可证

本项目以 [MIT 许可证](LICENSE) 发布。第三方组件与图形资源的许可说明见 [NOTICE](NOTICE)。
