# 构建和发布独立可执行文件

在 GitHub Actions 选择 **Build standalone Room** 并手动运行。`publish` 默认为关闭。六个原生 runner 分别构建 macOS、Linux、Windows 的 x64 与 arm64 程序，然后用各自的原生程序完成一次隔离的收发检查。[构建工作流](../.github/workflows/release.yml) · [GitHub runner 镜像](https://github.com/actions/runner-images)

构件名遵循 `room-<darwin|linux|win32>-<x64|arm64>`，Windows 额外带 `.exe`。每个构件旁有同名 `.sha256` 文件。把二者放入 `<离线资产目录>/<版本标签>/`，即可使用仓库安装器的离线模式。[Unix 安装器](../install.sh) · [Windows 安装器](../install.ps1)

## 准备正式发布

Windows 构建在原生 runner 上用系统 .NET Framework 编译器生成更新助手，并把它封装在同一个 Room 可执行文件中。安装后的程序可在退出前将已经核验的候选文件交给助手，助手等待原进程退出，再核对并替换目标。原生测试使用一次性程序副本验证换件和拒绝被改动的制品。

仓库维护者应先配置 GitHub 的 `release` environment、发布分支规则和审批人。签名材料存入该 environment 的 Secrets。`APPLE_CERTIFICATE_P12_BASE64` 是 Developer ID Application 证书包，`APPLE_CERTIFICATE_PASSWORD` 是证书包口令，`APPLE_SIGN_IDENTITY` 是签名身份。App Store Connect 公证使用 `APPLE_NOTARY_KEY_BASE64`、`APPLE_NOTARY_KEY_ID` 和 `APPLE_NOTARY_ISSUER_ID`。工作流在临时钥匙串中完成签名并在退出时清理。

将 `package.json` 的版本和已审核提交对应到同名 Git 标签，例如版本 `0.1.0` 对应标签 `v0.1.0`。正式发布时手动选择 `main`、打开 `publish` 并输入已存在的版本标签。工作流核对标签和选中提交一致。两个 macOS 程序须通过 Developer ID 签名校验、Apple 公证和签名后运行检查。发布任务再核对一次标签和六个文件的最终校验值，使用签名后的 macOS 程序创建 GitHub Release。标签、签名材料或公证缺失将停止发布。

每个架构的真实验证记录以对应 runner 的成功日志为准。构建和 smoke test 都可以通过手动构建独立验证。
