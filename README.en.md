# KartRider RL Training

[简体中文](./README.md) · English · [Noncommercial license](./LICENSE)

Train a kart driver on your own computer, watch it take a corner in 3D, and compare its fastest full race with its latest attempt. KartRider RL Training is an unofficial reinforcement learning workbench for the KartSim simulator. It runs local, single-player time trials. The browser dashboard is in Chinese, so the instructions below include the labels you will see on screen.

## Quick start on Windows x64

Use PowerShell and a browser. The first setup needs internet access to fetch KartSim, the project-local Node.js runtime, a 64-bit Python 3.12 training environment, and the assets you select. The default training setup uses the CPU. The repository contains the training software, setup scripts, and download manifest. Game assets are obtained separately. [Download manifest](./tools/downloads.json) · [Third-party notices](./THIRD_PARTY_NOTICES.md)

Clone the repository with Git, or download the source ZIP and open PowerShell in the extracted directory.

```powershell
git clone https://github.com/niubidevil/KartRider-RL-Training.git
cd KartRider-RL-Training
```

From the project root, install the portable runtime and start the setup service.

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\tools\prepare-portable-node.ps1
.\tools\start-dashboard.cmd setup
```

1. Open the local setup page. Select **准备网页与默认赛道** to prepare the web simulator and default track. When it finishes, select **准备 Python 训练依赖** to install the training environment. [Setup page on port 8792](http://127.0.0.1:8792/)
2. For the full game asset set, select **下载并校验完整赛道资源**. The full p3553 download is about 4.7 GB. [Setup and migration details, in Chinese](./Docs/迁移下载清单.md)
3. Select **复检** to check the installation, then **启动训练台** to start the dashboard. On later visits, run `.\tools\start-dashboard.cmd` from the project directory. [Training dashboard on port 8790](http://127.0.0.1:8790/web/)

The project hosts the pinned p3553 game assets as ZIPs in a GitHub Release. The dashboard can fetch just the containers needed for a track or kart and checks their SHA-256. For offline asset installation, extract the release ZIPs into `.runtime/KartSim-main/mirror/p3553/`. The game assets remain the property of their respective rights holders. [Game asset release](https://github.com/niubidevil/KartRider-RL-Training/releases/tag/p3553-51cf8d8b)

## Train your first driver

1. Open **训练 → 新建任务** (Training → New task). Choose **新建模型**, give the model a name, and keep the default track **城镇高速公路** (`village_R01`) and kart **正义 HT+** (`373`). The default time trial runs for two laps.
2. In **手动调参** (Manual), keep **简易模式** (Simple), **按局** (By race), and the default target of 10 races. Click **派发后台训练** to start. A finish, stall, or timeout counts as one training race. Closing the browser tab leaves the local trainer running.
3. Open **当前任务** (Current tasks) to follow progress and compare the best and latest official time trials. A new driver may stall before completing a lap. A fastest time appears once the driver completes a valid official race.
4. Open **历史任务** (History) to inspect the finished job, its settings, and the checkpoint it started from. Use the row menu to continue training or export a model. [Training and replay guide, in Chinese](./Docs/网页版训练与跑测.md)

Manual jobs save and stop when their race or time budget is complete. In **固参自动** (Fixed settings), a race-count job saves after each block of the chosen number of races and starts the next block with the same settings. You can pause it between blocks or during training. An hourly job finishes the learning batch in progress when its clock expires, then stops.

## Dashboard pages

| Page | What you can do |
| --- | --- |
| 总览 · Overview | See the fastest finish across the available records and jump to a current job or start a new one. |
| 训练 · Training | Create jobs, monitor progress and the last ten official evaluations, or inspect a past job’s scores, settings, and source checkpoint. |
| 数据 · Data | Browse a model’s training history and the ten fastest recorded finishes per ruleset. Open a replay or trace a finish back to its training job. |
| 资源管理 · Resources | Browse tracks by theme and karts by generation. Search by name or ID, check installation status, and import and validate custom tracks or vehicles. |
| 实机回放 · 3D replay | Replay saved race inputs, or choose a model, track, and kart to watch the model drive live. |
| 设置 · Settings | Check the local training environment, export a workspace migration package, or verify and restore one to a separate directory. |

## How training and scoring work

The Python trainer uses Gymnasium and Stable-Baselines3’s Proximal Policy Optimization (PPO). The policy reads the track and vehicle state, chooses controls, and learns from what happens next. Rewards can give credit for forward progress and finishing, or penalize time, stalls, and collisions. The dashboard ranks a driver by the simulator’s official finish time for a full race.

| Setting | What it does |
| --- | --- |
| Driving controls | A new full-control policy receives 114 numeric inputs, including vehicle state, upcoming gates, road boundaries, corner phase, input timing, and drift boost timing. Five action heads choose steering, throttle or brake, drift, nitro, and instant acceleration at the same decision. Start boost and nitro inventory updates are enabled. Existing models retain their saved driving protocol. |
| Practice budget | By-race training uses one kart for an exact count. By-hour training uses elapsed wall time and stops after the current learning batch. The default hourly setup is one hour with 16 virtual karts. You can use 1–16 karts to collect experience for the same policy. The rollout size must be divisible by the number of karts and the minibatch size. |
| Courses | Use normal starts or practice finishing from different positions. In **弯道专项** (Corner drill), enter a track section number and optionally enable a flying start. The simulation resets after that section so the policy can practice the same approach repeatedly. |
| Tuning | Simple mode exposes common settings. Professional mode adds simulation, controls, compute, and PPO settings. Custom mode lets you choose parameters and their allowed ranges, including through a JSON import. |
| Evaluation and recovery | New jobs run an official time trial every 20 learning batches and on pause or completion. Even a corner drill is scored by starting from the grid and finishing the full race. Once a fastest finish exists, three consecutive unfinished or sufficiently slower evaluations trigger a return to that policy, an optimizer reset, and a halved learning rate. Continuing a model uses its fastest compatible checkpoint, or the latest one if it has yet to finish. |

Current tasks show the last ten evaluations, including finish rate, times, and median finish time. Race details include collisions, remaining nitro, and time over the last 500 metres when available. Historical jobs retain the settings and model lineage used for each run. [Training design, in Chinese](./Docs/训练框架方案.md)

## Replays, models, and migration

- **Watch a recorded drive.** Open **数据** (Data), choose a model, and select a recorded finish. The browser replays the saved inputs against the recorded track, kart, and simulator revision. The leaderboard retains up to ten official finishes per ruleset. Imported race JSON files undergo replay verification before ranking.
- **Watch the policy make new decisions.** In **实机回放 → 模型实跑**, select a compatible model, track, and kart to run the exported ONNX policy in the 3D browser client. In **资源管理** (Resources), browse tracks by theme and karts by generation, or manage custom tracks and vehicles. [Track and vehicle coverage, in Chinese](./Docs/赛道与车型目录.md)
- **Share a driver or move a workspace.** History offers separate best and latest model ZIP exports. Import a ZIP on the New task page to resume training. To move jobs, checkpoints, and local records together, pause training and use the migration export in **设置** (Settings). Restore to a separate directory and prepare the required runtimes and game assets on the destination machine. [Migration guide, in Chinese](./Docs/迁移下载清单.md)

## Repository layout and tests

The dashboard sends your training configuration to a local Node.js service. That service schedules the Python trainer and connects it to KartSim. Python uses the karts’ driving experience to update the PPO policy, then exports it as an ONNX model that can drive in the browser’s 3D scene.

| Path | Contents |
| --- | --- |
| [`training/`](./training/) | Python training environments, PPO, curricula, checkpointing, model transfer, and ONNX export |
| [`web-sim/`](./web-sim/) | Node.js server, KartSim integration, simulation workers, timing, and replay protocols |
| [`web/`](./web/) | Browser dashboard, resource selectors, training monitor, and 3D replay interface |
| [`tools/`](./tools/) | Windows launchers, dependency and asset preparation, verification, and migration |
| [`test/`](./test/) | Protocol tests, simulator checks, training regressions, and browser integration tests |
| [`Docs/`](./Docs/README.md) | Chinese user guides, design notes, and verification records |

After installing the project-local Node.js runtime, run these lightweight checks from the project root. They verify race and policy protocol identity, recording compatibility, and paired evaluation rules using fixtures.

```powershell
.\.runtime\node\node.exe --test test/protocol.test.mjs test/paired-qualification.test.mjs
```

## Contributing and license

When reporting a driving or replay issue, include the track and kart IDs, model settings, simulator revision, and the steps needed to reproduce it. [Contributing](./CONTRIBUTING.md) · [GitHub issues](https://github.com/niubidevil/KartRider-RL-Training/issues)

The current version of the original software and its documentation is source-available under **PolyForm Noncommercial 1.0.0**. The license permits noncommercial uses such as personal study and hobby experiments. Commercial use requires separate permission from the rights holders. When distributing the software, include the terms or their URL and retain any required notices. [Full license](./LICENSE)

For the `b84c7f8` software under noncommercial terms, download the release tagged `b84c7f8-noncommercial`. Its program code is identical to the original. The license and accompanying documentation have been updated. Copies distributed under MIT retain their MIT grant. [Noncommercial reissue](https://github.com/niubidevil/KartRider-RL-Training/releases/tag/b84c7f8-noncommercial)

KartSim, third-party dependencies, game assets, and trademarks remain subject to their respective rights holders’ terms. [Third-party notices](./THIRD_PARTY_NOTICES.md)
