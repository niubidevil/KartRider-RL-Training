# 第三方声明 / Third-party notices

Required Notice: Copyright (c) 2026 KartRider RL Training contributors

## 中文

项目的 PolyForm Noncommercial 1.0.0 许可证适用于贡献者有权授权的原创训练器、控制台、仿真接口和文档。KartRider（跑跑卡丁车）的名称、商标和游戏素材归各自权利人所有。项目方已确认取得固定版本 p3553 游戏资源的公开再分发授权。素材使用范围由其权利人决定。本项目独立开发，与游戏权利人没有官方隶属关系。[项目许可证](./LICENSE)

| 来源 | 项目如何使用 |
| --- | --- |
| KartSim | 训练器和浏览器回放调用本机安装的 KartSim 客户端。默认版本为 `b506105df7f7891520296afed2d97b8eb62cf06d`。上游在该版本的说明中将 `mirror/` 下原版游戏资源的版权归于原权利人。[固定版本说明](https://github.com/kbl13350/KartSim/blob/b506105df7f7891520296afed2d97b8eb62cf06d/README.md) |
| p3553 游戏资源与目录 | 源码仓库保存赛道和车型目录及资源校验索引。本项目的固定资源 Release 单独提供 1,930 个原版容器，包含地图、贴图、音频等游戏内容。素材及上游目录数据的权利归原权利人，项目获得的再分发授权不向使用者授予额外权利。[游戏资源 Release](https://github.com/niubidevil/KartRider-RL-Training/releases/tag/p3553-51cf8d8b) · [资源校验索引](./tools/p3553-release-index.json) |
| KartSim-Train | 工作台布局、弯道专项与最快成绩等功能参考了 `e6009332e2d28a34e522f9e0255901c62788cfbb` 的流程。参考仓库未随本项目发布，运行本项目也无需安装它。[上游项目](https://github.com/NOTF-API/KartSim-Train) · [参考与适配记录](./Docs/KartSim-Train参考与适配.md) |
| Launcher_V2 | 早期原生客户端试验的可选参考，版本为 `dd33ee3277f55cdc683d60c7eb73e19c5c4f9b81`。网页训练无需安装此启动器。该版本附带 Academic Free License 3.0 文本。[上游许可证](https://github.com/yanygm/Launcher_V2/blob/dd33ee3277f55cdc683d60c7eb73e19c5c4f9b81/LICENSE.md) |

Python 训练端使用 PyTorch、Gymnasium 和 Stable-Baselines3。模型通过 ONNX 导出，浏览器用 ONNX Runtime Web 推理。安装脚本分别获取 Node.js、Python 及所需软件包，各发行包的许可证、版权和第三方声明仍适用于其内容。[版本清单](./tools/downloads.json) · [网页推理依赖锁文件](./web-sim/package-lock.json)

## English

PolyForm Noncommercial 1.0.0 covers the original trainer, dashboard, simulation interfaces and documentation that contributors have the right to license. The KartRider name, trademarks and game assets belong to their respective rights holders. The project owner has confirmed permission to publicly redistribute the pinned p3553 assets. Their rights holders determine the terms for using those assets. This is an independent project with no official affiliation with the game's rights holders. [Project license](./LICENSE)

| Source | How the project uses it |
| --- | --- |
| KartSim | The trainer and browser replay use a locally installed KartSim client. The default revision is `b506105df7f7891520296afed2d97b8eb62cf06d`. Its README attributes copyright in the original game resources under `mirror/` to their respective rights holders. [Pinned upstream README](https://github.com/kbl13350/KartSim/blob/b506105df7f7891520296afed2d97b8eb62cf06d/README.md) |
| p3553 game assets and catalogs | Git tracks the track and vehicle catalogs and the asset verification index. A separate project release supplies 1,930 original containers with game content such as tracks, textures and audio. Rights in these assets and upstream catalog data remain with their respective rights holders. The project's redistribution permission grants no additional rights to recipients. [Game asset release](https://github.com/niubidevil/KartRider-RL-Training/releases/tag/p3553-51cf8d8b) · [Asset verification index](./tools/p3553-release-index.json) |
| KartSim-Train | The dashboard layout, focused corner practice and fastest-result workflow draw on revision `e6009332e2d28a34e522f9e0255901c62788cfbb`. The reference repository is distributed separately and is optional for users of this trainer. [Upstream project](https://github.com/NOTF-API/KartSim-Train) · [Design notes in Chinese](./Docs/KartSim-Train参考与适配.md) |
| Launcher_V2 | An optional reference for earlier native-client experiments, pinned at `dd33ee3277f55cdc683d60c7eb73e19c5c4f9b81`. The browser trainer runs independently of this launcher. The pinned revision includes the Academic Free License 3.0 text. [Upstream license](https://github.com/yanygm/Launcher_V2/blob/dd33ee3277f55cdc683d60c7eb73e19c5c4f9b81/LICENSE.md) |

Python training uses PyTorch, Gymnasium and Stable-Baselines3. Policies are exported to ONNX and executed by ONNX Runtime Web in the browser. The setup tools fetch Node.js, Python and the required packages separately. Their distributions retain their own licenses, copyright notices and third-party notices. [Pinned dependencies](./tools/downloads.json) · [Web inference dependency lockfile](./web-sim/package-lock.json)
