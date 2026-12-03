# 构建和发布独立可执行文件

每次推送都会触发 macOS、Linux 和 Windows 验证。在 GitHub Actions 手动运行 **Build standalone Room** 可构建制品，`publish` 默认为关闭。六个原生 runner 分别运行测试套件，构建各自平台的 x64 或 arm64 程序，再用制品完成隔离收发检查。[验证工作流](../.github/workflows/verify.yml) · [构建工作流](../.github/workflows/release.yml)

构件名遵循 `room-<darwin|linux|win32>-<x64|arm64>`，Windows 额外带 `.exe`。每个构件旁有同名 `.sha256` 文件。把二者放入 `<离线资产目录>/<版本标签>/`，即可使用仓库安装器的离线模式。[Unix 安装器](../install.sh) · [Windows 安装器](../install.ps1)

如果装过 Room 的宿主资源，升级独立程序后，用新版本运行 `room skill install`，再重新加载宿主。Pi 和 OpenCode 的加载入口引用具体版本的运行时缓存，升级程序后需刷新这些路径。运行 `room doctor` 可核对资源版本。

## 准备正式发布

Windows 构建在原生 runner 上用系统 .NET Framework 编译器生成更新助手，并把它封装在同一个 Room 可执行文件中。安装后的程序可在退出前将已经核验的候选文件交给助手，助手等待原进程退出，再核对并替换目标。原生测试使用一次性程序副本验证换件和拒绝被改动的制品。

macOS 的两种签名方式使用相同的原生测试和签后收发验证。每个架构实际使用的方式会写入 GitHub Release 说明。

- 六项 Apple 凭据全部留空时，工作流使用 **ad-hoc 签名**并严格验签。此方式不提供 Apple 开发者身份或公证证明。
- 配置任意一项 Apple 凭据后，工作流要求 **Developer ID 签名和 Apple 公证**。在 `release` environment 中配置 `APPLE_CERTIFICATE_P12_BASE64`、`APPLE_CERTIFICATE_PASSWORD` 和 `APPLE_SIGN_IDENTITY` 用于开发者签名，配置 `APPLE_NOTARY_KEY_BASE64`、`APPLE_NOTARY_KEY_ID` 和 `APPLE_NOTARY_ISSUER_ID` 用于提交公证。缺项、签名失败或公证未获接受都会停止发布。临时钥匙串在步骤退出时清理。

发布沿用 GitHub 的 `release` environment 及其保护规则。将 `package.json` 的版本和已审核提交对应到同名 Git 标签，例如版本 `0.1.0` 对应标签 `v0.1.0`。手动选择 `main`、打开 `publish` 并输入已存在的版本标签。工作流核对标签与选中提交一致，在发布前复核六个最终文件的 SHA-256，再将文件和对应校验文件一同上传到 GitHub Release。

每个架构的真实验证记录以对应 runner 的成功日志为准。构建和 smoke test 都可以通过手动构建独立验证。

带预发布标识的标签（如 `v1.2.0-rc.1`）会创建 GitHub 预发行版，稳定更新通道继续使用正式版本。仅带构建元数据的标签（如 `v1.2.0+build-7`）按正式版本发布。
