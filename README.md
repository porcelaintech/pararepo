# Pararepo

[English](https://github.com/porcelaintech/pararepo/blob/main/README.en.md) · [公开源码](https://github.com/porcelaintech/pararepo) · [MIT 许可证](LICENSE)

**让多个编程 Agent 同时改同一个 Git 仓库，各自在独立工作树里开发。** 在 Mac 看板上查看每项需求的进度和验证结果，通过核验的改动才能进入共享基线，并在提出需求的原对话中收到结果。

[下载 macOS 版](#macos-安装包) · [试跑一次并行开发](#试跑一次并行开发) · [在 GitHub 上 Star](https://github.com/porcelaintech/pararepo)

## 试跑一次并行开发

先按下文安装应用、验证 Agent 连接，再挑一个已有初始提交的本地 Git 仓库，最好是可以随意修改的练习仓库。

1. 在连接了 Pararepo 的 Agent 里打开该仓库，新开两个会话。在第一个会话里说：「用 Pararepo 登记并完成：新增 `greeting.txt`，内容为 `Hello from Pararepo`。」在第二个会话里说：「用 Pararepo 登记并完成：新增 `farewell.txt`，内容为 `Goodbye from Pararepo`。」
2. 在 macOS 看板中打开这两项需求，查看各自的工作树路径和验证状态。两个会话分别修改各自的副本。
3. 回到原对话查看交付结果。看板显示已接收后，在共享基线中确认两个文件都已纳入。若仍在等待接收，查看看板中的状态和当前接收设置。

## macOS 安装包

按界面语言任选一个独立安装包。两个版本都安装为 **Pararepo.app**。切换语言时，把新下载的应用替换到原安装位置，继续使用已有的项目和设置。

- [下载中文版 DMG](https://github.com/porcelaintech/pararepo-releases/releases/download/v0.2.2/Pararepo-0.2.2-macOS-arm64-zh.dmg)
- [Download the English DMG](https://github.com/porcelaintech/pararepo-releases/releases/download/v0.2.2/Pararepo-0.2.2-macOS-arm64-en.dmg)

[查看 GitHub 最新发行版](https://github.com/porcelaintech/pararepo-releases/releases/latest)

Apple Silicon 版内含 Node.js、npm 和界面资源。原生窗口的部署目标与内置运行时相同，本轮在 macOS 26.6.2 验证。项目管理需要本机已有 Git。当前安装包供本机测试，尚未完成 Apple Developer ID 签名与公证。

1. 打开 `Pararepo-0.2.2-macOS-arm64-zh.dmg`，把 **Pararepo.app** 拖到磁盘映像里的 **Applications**。如果旧版已经装在个人的「应用程序」文件夹（`~/Applications`），请将新版拖入同一个文件夹并选择「替换」，已有 Agent 的连接路径会继续有效。
2. 从访达的「应用程序」打开 **Pararepo.app**。如果 macOS 提示无法验证，请参阅磁盘映像里的 **00 安装指南 - Pararepo.pdf**。
3. 在「本机连接设置」选择要连接的 Agent。按宿主提示完成信任或重新打开会话。页面会区分已保存配置和已验证连通。

本机任务通过已核验身份的原生会话登记。连接设置页独立查询 Pararepo 自己的注册项，并用实际调用记录确认连通状态。 旧连接更新后，若设置提示「补全连接」，请在本机连接设置完成适配器更新，再按宿主提示重载。

要让同一用户的 Codex 聊天共用 Pararepo 授权，可在「本机连接设置」的 Codex 行选择「始终允许」。这个选择覆盖该连接的读取和写入工具，单独设置过的工具规则优先。Codex 自身弹窗里的 Always Allow 只保存当前工具的选择。要恢复 Codex 默认行为，可在用户配置文件 `~/.codex/config.toml` 的 `[mcp_servers.pararepo]` 下移除 `default_tools_approval_mode`，再重新加载 MCP 配置。使用自定义 `CODEX_HOME` 时，配置文件位于该目录。[Codex MCP 设置](https://developers.openai.com/codex/mcp/)

如果 Codex 的项目目录用于存放资料，开发工作树位于别处，Pararepo 可以读取项目目录里已有的 `CANONICAL_REPO.json`。版本 1 使用 `canonical_entry` 指向项目目录下的工作树入口，允许符号链接。只有实际 Git 公共目录和当前分支分别匹配 `git_common_dir` 和 `branch_observed` 时，Pararepo 才会向原对话提供可用于登记的路径和分支。登记仍以任务选择的来源为准。

项目根目录的版本 2 `CANONICAL.json` 可以通过 `canonical_entry`、`canonical_target_relative`、`git_common_dir_relative` 和 `identity.branch_observed` 指明实际源码和分支。两条源码路径须指向同一检出，且 Git 公共目录和源码都须位于项目根内。符合声明的仓库使用项目根目录名显示，并可直接从项目根目录登记任务。

对于带项目 Markdown 文档、且只有一个直接子目录的普通项目目录，如果该子目录拥有已提交的 Git 检出及自身的 `.git` 目录，Pararepo 也会识别外层项目。可选择外层目录或实际检出，侧边栏使用项目目录名，需求和产物仍然关联原有 Git 仓库身份。存在多个目录或需要指定其他源码布局时，可以通过 `CANONICAL.json` 明确声明。

项目通过 `stable_source_entry_relative` 和 `workflow_registry_relative` 声明当前稳定快照时，登记也可选稳定入口或其当前快照路径。Pararepo 核对登记目录、快照的 `STABLE.json`、源码清单摘要及 Git 分支提交，再从可信 Git 基线创建工作副本。历史、失效或与分支不一致的快照会提示核对来源。原任务仍使用它已固定的提交。

接管后，Pararepo 按固定需求与检查配置核验候选，旧维护工具的历史审计结果可作为输入。npm 和 pnpm 仓库按已提交的包管理器声明和锁文件选择验证入口。pnpm 10 工作区使用本地已安装的匹配工具和 v10 依赖缓存，隔离副本执行冻结安装、原有测试和构建。可用 `PARAREPO_OFFLINE_PNPM_STORE` 指向所有者准备的 v10 缓存目录。登记回执会列出依赖准备情况。对于原先误认作 npm 的自动配置，可用 `pararepo profile REPO_ID --detect --for-matrix ID` 在入队前重新绑定，并保留专项检查。仓库默认配置和已固定任务各自生效。

需要回环服务或独立进程环境的检查可在已批准的 profile 中为该项指定 `containerImage`，值为已安装在本机 Docker 引擎的完整 `sha256:…` 镜像身份。验证器按固定来源传入仓库文件与离线依赖，在容器自己的回环网络、进程空间和临时目录内运行原命令，可启动本次检查独占的数据库。镜像提供已核准的工具链，命令及前置服务由项目配置确定。回执绑定执行镜像、平台与引擎版本。安装包或镜像缺少必要工具时，按诊断补齐后复用原需求。

声明独立稳定快照的本机仓库，需要在组合验证中返回 `req.stable-source-inventory` 文件检查。其 JSON 包含 `version` 和 `files`，每项给出相对路径 `path`、字节数 `bytes` 和 `sha256`。可把该检查放入受控仓库配置供新任务复用。系统从固定 Git 对象物化清单，核对实物，持项目声明的发布锁切换稳定入口，再完成 Git 接收事务。此快照格式使用 系统 Perl 的文件锁协调发布锁。中断后沿用原接收身份恢复。

专项检查在独立副本中执行。添加时传入不带 `req.` 的 ID，可用 `environmentFrom` 引用当前任务配置中已有的检查，例如 `pnpm-test`。专项检查继承该项已批准的依赖和固定镜像配置，有 pnpm 锁定输入时先做独立的离线冻结安装。需要临时数据库等服务的检查由自己的程序启动服务。

专项回归可以在同一次执行中校验断言并把 TAP 等结果写到 `PARAREPO_OUTPUT_DIR`。仓库所有者可在 profile 中将确定性的基础源码检查声明为 `sourceReuse: true`。这类检查只读取当前仓库的固定源码，可以用 `sourceInputs` 进一步限定沙箱可读的仓库路径。独立的性能测量、依赖其他仓库的组合检查以及产物验证各自保留执行证据。

已绑定的专项检查配置有误时，在原会话用 `pararepo_repair_check` 指定 Matrix 修订、当前配置摘要、回执里记录的完整检查 ID、修正程序和原因。Pararepo 在已提交的任务源码上隔离试跑，通过才绑定新配置，并保存旧摘要与试跑回执。原检查阶段与证据要求继续适用。已有队列请求时先撤回或协调，修正后重新提交并走正常接收。

项目所有者可用 `pararepo profile REPO_ID FILE --for-external COMMIT --reason REASON` 为一次外部基线推进批准独立的检查配置。配置只用于当前可信基线到指定外部提交这一次核验，原任务及队列继续使用各自已绑定的检查。外部检查需要产生独立的核验证据。声明稳定快照的项目还需生成清单，由 Pararepo 对照固定 Git 对象核对已发布快照并记录接收。

可以选择普通检出、已初始化的子模块、Git 工作树或裸仓库目录。路径可以通过符号链接指向真实检出。同一 Git 公共目录的入口会合并登记。移动已登记的工作树后，用新路径重试。公共目录和可信基线核验通过后，原有任务会关联到新路径。选中未初始化的子模块时，先准备其检出，再继续登记。分离 HEAD 且没有已确认基线时，只有唯一的本地产品分支正好指向当前提交，才会据此登记。

打包版命令行入口位于应用包内的 `Contents/Resources/app/bin/pararepo`。核心账本及工作区默认位于 `~/.pararepo`，可通过 `PARAREPO_HOME` 指定独立位置。启动器日志在 `~/Library/Application Support/Pararepo/launcher/dashboard.log`。

## 接入其他本机 Agent

Pararepo 使用同一套本机会话和 MCP 工具治理仓库。连接设置可管理 Codex、Claude Code 和 DeepSeek Harness 的安装。能提供原生会话事件及本地 stdio MCP 的其他 Agent，可以接入同一工作流。Shell、网络、GitHub CLI 与其他 MCP 工具的权限由宿主和用户决定。Pararepo 的登记、核验与交付规则适用于通过 Pararepo 管理的仓库任务。

- **Pi** 使用仓库中的 `src/hosts/pi/extension.mjs`。设置 `PARAREPO_BIN` 为 Pararepo 的绝对可执行路径，启动 Pi 时用 `-e /absolute/path/to/extension.mjs` 加载扩展。Pi 需要提供 `registerMcpServer` 和 `agent_before_settle` 事件。
- **其他 Agent** 运行 `pararepo adapter NAME` 取得本机事件入口和 MCP 配置。适配器在实际会话中发送 `SessionStart`、`UserPromptSubmit`、`Stop`，为事件提供宿主的会话 ID、轮次 ID 和绝对工作目录。编辑完成后也可发送 `PostToolUse`。把返回的 `additionalContext` 加入对应会话。将 `pararepo_session` 私下绑定到 Pararepo MCP 连接，或只在给 Pararepo 的调用中附带，避免把凭据放入模型上下文和其他工具。

适配器可以在启动 MCP 进程时传入 `PARAREPO_ADAPTER_HOST`、`PARAREPO_ADAPTER_SESSION_ID` 和 `PARAREPO_ADAPTER_SESSION_TOKEN`，将进程固定到同一已核验会话。实际修改以登记结果中的工作副本为准。仅有普通 MCP 连接器的宿主，还需要可信的会话事件来源才能登记并跟踪原生任务。

### 通过 MCP 客户端登记需求

已连接的客户端可以通过原生 hook 凭据或 MCP 调用的会话元数据绑定需求。Agent 使用原有的登记、工作树和交付流程。已有 Work 客户端传入的 `host="chatgpt-work"` 仍然有效。宿主展示名可以更新或省略。

每个客户端可以在本机 stdio 的 `tools/call.params._meta` 中随调用提供以下字段。由集成方填入，用户照常提需求即可。

```json
{"pararepo/turn":{"issuer":"com.example.agent","sessionId":"conversation-12","turnId":"turn-5"}}
```

`issuer` 是集成的稳定标识，产品更名时沿用。重连沿用会话 ID，新用户轮次更换轮次 ID。也可以使用元数据中的 `issuer`、`sessionId` 和 `turnId`。使用自有命名空间的客户端也可成对传递 `org.example.agent/thread_id` 和 `org.example.agent/turn_id`，无需登记厂商名。使用无前缀字段且未提供 issuer 的客户端使用 MCP 初始化的 `clientInfo.name` 作为命名空间，此时该值需跨更新稳定。Work 已有的 OpenAI 会话和轮次字段继续使用原有的账本标识。签发过的原生会话凭据继续关联原需求。

MCP 服务在初始化时提供登记指引。收到明确的新需求时，Agent 调用 `pararepo_begin`；继续已有需求时调用 `pararepo_context`。通过元数据绑定的轮次在最后一次交付、提问或暂停调用中传入 `closeTurn: true`。如果通过提问工具在同一轮收集回复，先保持轮次开启。收尾调用会核对本轮需求并返回收尾状态和待办事项。仅当本轮没有这类调用时，才单独核对需求并调用 `pararepo_work_end_turn`。服务需能收到调用并访问项目账本。仅带工具请求 ID 的调用无法确定原用户轮次。

## 从另一台机器共同开发

单机使用只需打开应用。两台机器要共享仓库时，请在其中一台建立权威接收端，在另一台一次性配对。两边都保留自己的原生 Agent 和工作副本。下文的 `pararepo` 表示应用中 `Contents/Resources/app/bin/pararepo` 的完整路径，或开发检出的 `bin/pararepo`。

1. **在接收端允许一个明确的来源范围。** 运行 `pararepo allow-source /absolute/path/to/approved-repositories`，或 `pararepo allow-source https://git.example.org/my-team`。使用本人有权维护的目录或组织范围；客户端只能提交允许范围的仓库身份。受保护分支继续遵循原 Git 服务的授权和合并规则。服务拒绝推进时，保留就绪候选，经原服务授权完成后再核验实际进入目标分支的版本。
2. **启动共享服务。** 在接收端进程的环境中分别设置 `PARAREPO_READ_TOKEN` 和 `PARAREPO_WRITE_TOKEN` 为两个不同的高强度私密随机值，保存在用户自己的密钥管理位置。使用受信 SSH 时，可以执行 `pararepo serve --host 127.0.0.1 --port 47951`，再在客户端建立 `ssh -N -L 47952:127.0.0.1:47951 user@receiver`。使用 HTTPS 时，另设 `PARAREPO_TLS_CERT_FILE` 与 `PARAREPO_TLS_KEY_FILE` 为证书和私钥文件，并将 `--host` 绑定证书匹配、在接收端可解析的主机名称。客户端须信任签发机构。配置共享凭据的服务端口用于授权的项目读取与受控操作，机器自己的 Agent 连接设置由另外打开的本地 Dashboard 管理。
3. **客户端配对一次。** 在客户端进程环境中将 `PARAREPO_TOKEN` 设为接收端发放的写入凭据，再执行 `pararepo pair http://127.0.0.1:47952`；HTTPS 部署则传真实接收端 HTTPS 地址。之后，从已授权来源继续维护已有项目时，Agent 可沿已绑定的共同基线工作。断连时保留已知状态，重新连接后再提交权威接收。普通 Dashboard 使用者无需选队序或逐仓填写连接密钥。

Apple Silicon 安装包已在本机隔离环境验证独立客户端、TLS 权限和双机协作的协议行为。目标云主机上的网络、证书、真实生产账号及 Git 分支权限仍需在该环境验证。官方 Node.js 发行版所带的 npm 可以离线执行已有依赖的检查。项目缺失锁定的依赖或可信缓存时，先准备对应依赖。

## 从开发仓库的源码检出运行

以下构建、测试和重新打包命令供完整的开发仓库使用。已安装的 macOS 应用包含运行所需的源码与编译好的界面，可以直接打开。

本地仓库所有者可运行 `pararepo auto-receive REPO_ID on` 启用自动接收。运行中的本地服务会尝试接收已就绪的请求，服务重启后也会继续扫描队列。使用 `off` 关闭后续自动领取。两个方式共用原有的接收回执、冲突工作树和恢复流程。

需要 Node.js 22.18 以上、Git，以及一次构建前端所需的 npm 依赖。使用已有构建的 `ui/dist` 时可跳过前端安装及构建。

日常开发先运行一次 `npm ci --prefix ui`，再运行 `npm run dev`。打开终端显示的本机地址，前端修改会自动刷新。使用默认数据目录时，若桌面应用正在运行，开发页会沿用它的 Agent 连接设置。可通过 `PARAREPO_HOME` 指定独立测试数据。

```sh
npm ci --prefix ui
npm run build:ui
npm test
node src/cli.ts serve
```

`serve` 启动后会输出本机看板地址。源仓中的 `bin/pararepo` 使用 PATH 中的 Node；macOS 包中的同名入口使用内置 Node。

## 在 Apple Silicon Mac 重新打包

面向用户签名、公证和发布应用内更新时，参见 [macOS 更新发布流程](packaging/UPDATES.md)。

打包需要 Xcode 命令行工具，以及包含 `bin/node`、npm 和原始许可文件的 macOS arm64 Node.js 发行目录。指定语言时，请先提交源码改动，确保工作树干净，并准备好界面锁文件所需的 npm 离线缓存。制包脚本从固定提交读取源码并重新构建对应语言的界面。

```sh
node scripts/package.mjs --language zh --runtime /absolute/path/to/node-distribution
```

生成英文安装包时使用 `--language en`。每次只构建所选语言的安装包，DMG 文件名分别以 `-zh.dmg` 或 `-en.dmg` 结尾。本地开发如需复用已构建的 `ui/dist`，可在默认候选制包命令中省略 `--language`。DMG、整包摘要和文件清单写入 `dist/`。清单注明 Git 提交、工作树状态和内置 Node.js 版本。改用 `--format zip` 可以重跑旧版 ZIP 安装回归。

打包输入按用途目录收集。运行代码、宿主资源、前端源码与构建配置及整个 `ui/dist` 可以包含任意后缀的普通文件。开发检出的源码输入使用 Git 已跟踪的路径，新增运行文件需先加入 Git。打包先核对输入与应用内容的路径、大小、摘要及可执行状态，再挂载 DMG 或解压 ZIP 回读核验。受控发布还会比对控制器中实际加载的打包规则与固定源码。如果规则版本不一致，从该发布固定的源码运行制包。

需要将已接收的改动装入本机时，用 `pararepo_begin` 登记发布需求，选择 `target=release` 和 `deliveryRequirement=installed_desktop`。调用 `pararepo_release_pin` 固定本批提交和任务清单，可用 `requiredMatrixIds` 点名必须已接收的需求。其他任务可在自己的工作副本继续修改。用 `pararepo_release_build` 生成并验证 DMG，安装并启动后再用 `pararepo_release_install_verify` 核对实际应用和运行资源。用 `pararepo_release_show` 读取本批收录、锁定时的在途任务和安装回执。同一版本号的不同构建各自使用独立的发布 ID。单独运行 `node scripts/package.mjs --scope all-changes` 可以从已接收快照制包。默认桌面发布和 `--scope all-changes` 遇到已有固定提交但缺接收回执的需求会列出其 ID 并暂停，未提交的并行工作可继续。需要分批发布时，在 `requiredMatrixIds` 明确列出本批已接收的需求。

设计或接口会影响既有产品文件时，生产任务用 `outputScopes` 声明稳定的输出键、适用路径及文件资格，并用 `pararepo_result` 发布固定结果。消费者从 `pararepo_begin` 或 `pararepo_context` 读取适用范围，将生产者、修订、输出键、资格和实际使用文件的 SHA-256 写入 `dependencies`。可在开发期间读取草稿，提交时和接收前会重新检查受影响的路径。设计升级后需修订消费任务并重跑对应状态。

## 许可证

Pararepo 自有源码按 MIT 许可证发布，授权包括 v0.2.0 对应源码提交 `1a8a6295`。第三方组件、字体及安装指南截图沿用各自许可，详见 [UI 第三方声明](ui/licenses/NOTICE.md) 和 [截图许可](design/first-open/NOTICE.txt)。
