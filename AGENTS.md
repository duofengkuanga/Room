# Room

- 始终在 `main` 上开发与提交；验收通过后直接 `git push origin main`（用户已授权），交付前核对 `origin/main` 与本地 `HEAD` 一致。
- 含 loopback/Unix socket 或 `lsof` 的用例需在沙箱外用 Node `>=22.19` 运行；涉及打包路径时做一次 `scripts/build-standalone.mjs` 烟雾验证。
