# 构建和发布独立可执行文件

每次推送都会触发 macOS、Linux 和 Windows 验证。在 GitHub Actions 手动运行 **Build standalone Room** 可构建制品，`publish` 默认为关闭。六个原生 runner 分别运行测试套件，构建各自平台的 x64 或 arm64 程序，再用制品完成隔离收发检查。[验证工作流](../.github/workflows/verify.yml) · [构建工作流](../.github/workflows/release.yml)

构件名遵循 `room-<darwin|linux|win32>-<x64|arm64>`，Windows 额外带 `.exe`。每个构件旁有同名 `.sha256` 文件。把二者放入 `<离线资产目录>/<版本标签>/`，即可使用仓库安装器的离线模式。[Unix 安装器](../install.sh) · [Windows 安装器](../install.ps1)

如果装过 Room 的宿主资源，升级独立程序后，用新版本运行 `room skill install`，再重新加载宿主。Pi 和 OpenCode 的加载入口引用具体版本的运行时缓存，升级程序后需刷新这些路径。运行 `room doctor` 可核对资源版本。

## 准备正式发布

Windows 构建在原生 runner 上用系统 .NET Framework 编译器生成更新助手，并把它封装在同一个 Room 可执行文件中。安装后的程序可在退出前将已经核验的候选文件交给助手，助手等待原进程退出，再核对并替换目标。原生测试使用一次性程序副本验证换件和拒绝被改动的制品。

仓库维护者应先配置 GitHub 的 `release` environment、发布分支规则和审批人。签名材料存入该 environment 的 Secrets。`APPLE_CERTIFICATE_P12_BASE64` 是 Developer ID Application 证书包，`APPLE_CERTIFICATE_PASSWORD` 是证书包口令，`APPLE_SIGN_IDENTITY` 是签名身份。App Store Connect 公证使用 `APPLE_NOTARY_KEY_BASE64`、`APPLE_NOTARY_KEY_ID` 和 `APPLE_NOTARY_ISSUER_ID`。工作流在临时钥匙串中完成签名并在退出时清理。

将 `package.json` 的版本和已审核提交对应到同名 Git 标签，例如版本 `0.1.0` 对应标签 `v0.1.0`。正式发布时手动选择 `main`、打开 `publish` 并输入已存在的版本标签。工作流核对标签和选中提交一致。两个 macOS 程序须通过 Developer ID 签名校验、Apple 公证和签名后运行检查。发布任务再核对一次标签和六个文件的最终校验值，使用签名后的 macOS 程序创建 GitHub Release。标签、签名材料或公证缺失将停止发布。

每个架构的真实验证记录以对应 runner 的成功日志为准。构建和 smoke test 都可以通过手动构建独立验证。

带预发布标识的标签（如 `v1.2.0-rc.1`）会创建 GitHub 预发行版，稳定更新通道继续使用正式版本。仅带构建元数据的标签（如 `v1.2.0+build-7`）按正式版本发布。
