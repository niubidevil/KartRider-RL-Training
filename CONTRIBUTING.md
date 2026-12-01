# 贡献指南 · Contributing

## 中文

欢迎提交问题报告、代码和文档改进。报告驾驶行为时，请注明游戏修订版、地图、车型、种子和训练方式，以及怎样重现、预期表现和实际结果。报告安装问题时，请写明 Windows 版本、失败的命令和第一条错误消息。公开的日志和样例请移除本机个人信息与访问令牌。

从 `main` 建立分支，完成改动后向 `main` 提交拉取请求。请说明用户能观察到的变化，并列出实际运行的验证命令。若改动训练协议，请同时验证新模型训练、旧模型续练或回放。设置、示例和本机测试入口见[中文版项目说明](./README.md)。

## English

Bug reports, code changes and documentation improvements are welcome. For a driving issue, include the game revision, track, kart, seed, training mode, reproduction steps, and expected and observed results. For a setup issue, include the Windows version, the command that failed and its first error message. Remove personal information and access tokens from public logs and examples.

Create a branch from `main` and open a pull request against `main`. Describe the change a user will see and list the checks you ran. For training protocol changes, exercise a fresh model and a relevant continuation or replay from an older model. Setup steps, examples and test entry points are in the [English project guide](./README.en.md).

原创代码和文档贡献沿用项目当前的非商业许可。Original code and documentation contributions use the project’s current noncommercial license. [PolyForm Noncommercial 1.0.0](./LICENSE)

## 快速检查 · Quick checks

在项目根目录用已准备好的 Node.js 运行协议与评估测试。Run these protocol and evaluation tests from the repository root with the project’s Node.js runtime.

```powershell
& .\.runtime\node\node.exe --test test/protocol.test.mjs test/paired-qualification.test.mjs
```

上传自己有权分享的最小样例即可。Please share only minimal examples you have permission to distribute. [第三方材料与资源 / Third-party notices](./THIRD_PARTY_NOTICES.md)
