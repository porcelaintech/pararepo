# Pararepo

[Simplified Chinese](https://github.com/porcelaintech/pararepo/blob/main/README.md) · [Source code](https://github.com/porcelaintech/pararepo) · [MIT License](LICENSE)

**Run multiple coding agents on the same Git repository, each in its own worktree.** Follow each task and its checks in the Mac dashboard. Verified changes can enter your shared baseline, and results come back to the agent conversation that started the task.

[Download for macOS](#install-on-an-apple-silicon-mac) · [Try two tasks in parallel](#try-two-tasks-in-parallel) · [Star on GitHub](https://github.com/porcelaintech/pararepo)

## Try two tasks in parallel

Install the app and verify your agent connection using the instructions below. Choose a local Git repository with an initial commit. A scratch repository works well.

1. Open that repository in two separate sessions of your connected agent. In the first, ask “Use Pararepo to register and complete this task: Create `greeting.txt` containing `Hello from Pararepo`.” In the second, ask “Use Pararepo to register and complete this task: Create `farewell.txt` containing `Goodbye from Pararepo`.”
2. Open both tasks in the Mac dashboard. Check the worktree path and verification status for each task. Each session edits its own copy.
3. Return to the original conversations for the results. Once the dashboard shows that both tasks have been accepted, check that both files are in the shared baseline. If a task is awaiting acceptance, check its status in the dashboard and review the repository's reception settings.

## Install on an Apple Silicon Mac

Choose the language you want to use. Each download contains a complete installer.

- [Download the English DMG](https://github.com/porcelaintech/pararepo-releases/releases/download/v0.2.2/Pararepo-0.2.2-macOS-arm64-en.dmg)
- [Download the Chinese DMG](https://github.com/porcelaintech/pararepo-releases/releases/download/v0.2.2/Pararepo-0.2.2-macOS-arm64-zh.dmg)

The app includes Node.js, npm, and the dashboard. Project management requires Git on your Mac. The native window and the bundled runtime share a minimum macOS version. The release notes list the system requirements. [Latest GitHub release](https://github.com/porcelaintech/pararepo-releases/releases/latest)

1. Open the English DMG and drag **Pararepo.app** to **Applications**. When updating or switching languages, replace the app in its existing folder, including `~/Applications` if that is where you installed it. This keeps existing agent connection paths valid and preserves your projects and settings.
2. Eject the disk image, then open **Pararepo.app** from Applications in Finder. This build has no Apple Developer ID signature or notarization. If macOS blocks the first launch, follow **00 Installation Guide - Pararepo.pdf** inside the disk image.
3. Open **Local connections**, select your coding agent, and follow its prompts to trust the integration or reopen the session. The page lists Pararepo's entries for this machine and checks actual calls to distinguish saved settings from a verified connection. For an older connection marked **Complete setup**, update the adapter there, then reload the host as directed.

To use one Pararepo approval across Codex chats for the same user, choose **Always allow** on the Codex row in **Local connections**. This covers the connection’s read and write tools. Individual tool rules take precedence. The Always Allow button in a Codex tool prompt saves a choice for that tool. To restore the Codex default, remove `default_tools_approval_mode` from `[mcp_servers.pararepo]` in your user `~/.codex/config.toml` and reload the MCP configuration. With a custom `CODEX_HOME`, use the config file in that directory. [Codex MCP settings](https://developers.openai.com/codex/mcp/)

The installed command-line entry point is `Contents/Resources/app/bin/pararepo` inside the app. Pararepo stores its ledger and workspaces under `~/.pararepo` by default. Set `PARAREPO_HOME` to use a separate location. The launcher log is at `~/Library/Application Support/Pararepo/launcher/dashboard.log`.

## Choose a project or repository

Register tasks from a verified native agent session. The host manages its tool permissions and determines when the agent can end a reply. Pararepo prepares a worktree for the task and observes which paths the agent edits.

You can select a regular checkout, an initialized submodule, a linked worktree, or a bare repository. Symlinks may point to the actual checkout. Entries that share a Git common directory use the same repository identity. If a registered worktree moves, retry with its new path. After checking the common directory and trusted baseline, Pararepo associates the existing task with that path. Initialize a submodule before selecting it. For a detached HEAD with no confirmed baseline, Pararepo can register it when exactly one local product branch points to that commit.

A project directory can also identify its source through any of these layouts.

- **Codex project with a worktree entry.** A version 1 `CANONICAL_REPO.json` in the project directory can name a worktree entry using `canonical_entry`. The entry may be a symlink. Pararepo supplies the path and branch to the original conversation when the actual Git common directory matches `git_common_dir` and the branch matches `branch_observed`. Registration uses the source selected for the task.
- **Project root with a source declaration.** A version 2 `CANONICAL.json` can specify `canonical_entry`, `canonical_target_relative`, `git_common_dir_relative`, and `identity.branch_observed`. Both source paths must resolve to the same checkout. The checkout and its Git common directory must be inside the project root. You can register from that root, and its name appears in the sidebar.
- **Project wrapping one checkout.** A directory with project Markdown files and exactly one immediate subdirectory can represent a project when the subdirectory contains a committed checkout with its own `.git` directory. You can select either directory. The sidebar uses the outer project's name, and tasks and artifacts keep the existing repository identity. Use `CANONICAL.json` to choose the source when the layout has several directories or another structure.
- **Published stable snapshot.** If the project declares `stable_source_entry_relative` and `workflow_registry_relative`, select the stable entry or its current snapshot. Pararepo checks the registry, the snapshot's `STABLE.json`, the source inventory digest, and the Git branch commit before creating a worktree from the trusted baseline. Pararepo asks you to review the source if the snapshot is historical, invalid, or inconsistent with the branch. Existing tasks keep their pinned commits.

## Verify changes

Pararepo checks each candidate against its pinned requirements and check profile. Historical audits from an earlier maintenance system can serve as inputs. npm and pnpm projects use the package manager declaration and lockfile committed to the repository.

- **Offline dependencies.** For pnpm 10 workspaces, install the matching local toolchain and provide the v10 dependency store. Pararepo runs a frozen install, the project's tests, and its build in an isolated copy. Set `PARAREPO_OFFLINE_PNPM_STORE` to point to an owner-prepared store. The registration receipt reports dependency readiness. If automatic detection selected npm for a pnpm task, run `pararepo profile REPO_ID --detect --for-matrix ID` before queuing it. This rebinds the task while preserving its task-specific checks. The repository default and profiles already pinned to tasks take effect independently.
- **Checks that need a local service.** In an approved check profile, set `containerImage` to the full `sha256:...` identity of an image already installed in the local Docker engine. Pararepo supplies the pinned repository files and offline dependencies. The check runs its configured command in the container's own process space, temporary directory, and loopback network. It can start a database for that run. The image provides the approved toolchain, and the project configures the commands and services. The receipt records the image, platform, and engine version. If a tool is missing, prepare the required package or image and retry the same task.
- **Stable snapshot inventory.** A repository publishing an independent stable snapshot must return a `req.stable-source-inventory` file check in combined verification. Its JSON contains `version` and a `files` array. Each entry contains the relative `path`, byte count `bytes`, and `sha256`. The repository owner can configure the check for future tasks. Pararepo materializes the inventory from pinned Git objects, verifies the files, switches the stable entry under the project's publication lock, and completes Git reception. This snapshot format uses system Perl file locking. After an interruption, recovery uses the same reception identity.
- **Task-specific checks.** These run in isolated copies. Add a check with an ID that omits the `req.` prefix. Set `environmentFrom` to an existing check in the task profile, such as `pnpm-test`, to inherit its approved dependencies and pinned image. With locked pnpm inputs, each check runs its own offline frozen install. Its own program starts any temporary services. A regression check can verify assertions and write output such as TAP into `PARAREPO_OUTPUT_DIR` in the same run.
- **Reusing deterministic results.** A repository owner can set `sourceReuse: true` for a deterministic baseline check that reads the repository's pinned source. Use `sourceInputs` to narrow the paths the sandbox allows it to read. Performance measurements, checks combining other repositories, and artifact verification each retain their own execution evidence.
- **Repairing a bound check.** In the original conversation, use `pararepo_repair_check` with the Matrix revision, current profile digest, full check ID from its receipt, corrected program, and reason. Pararepo runs a trial against the task's committed source in isolation. A successful trial binds the corrected profile and records the old digest and trial receipt. The same check phase and evidence requirements apply. If a queue request already exists, withdraw or coordinate it before resubmitting the repaired task for reception.
- **External baseline changes.** An owner can approve a profile for one external update with `pararepo profile REPO_ID FILE --for-external COMMIT --reason REASON`. It applies only from the current trusted baseline to that external commit. Existing tasks and queue entries retain their bound profiles. External checks produce independent verification evidence. Projects publishing stable snapshots also produce an inventory, which Pararepo verifies against the pinned Git objects and published snapshot before recording reception.

## Connect another local agent

Local connections supports Codex, Claude Code, and DeepSeek Harness. Other agents can use the same workflow if they supply trusted native session events and a local stdio MCP connection.

- **Pi.** Set `PARAREPO_BIN` to the absolute path of the Pararepo executable. Start Pi with `-e /absolute/path/to/extension.mjs` to load `src/hosts/pi/extension.mjs` from the repository. Pi must provide `registerMcpServer` and the `agent_before_settle` event.
- **Other agents.** Run `pararepo adapter NAME` to obtain the local event entry point and MCP configuration. For a real session, send `SessionStart`, `UserPromptSubmit`, and `Stop` events with the host's session ID, turn ID, and absolute working directory. An adapter can also send `PostToolUse` after an edit. Add the returned `additionalContext` to that session. Bind `pararepo_session` privately to the Pararepo MCP connection or attach it only to calls made to Pararepo. Keep credentials out of the model context and other tools.

The adapter can pass `PARAREPO_ADAPTER_HOST`, `PARAREPO_ADAPTER_SESSION_ID`, and `PARAREPO_ADAPTER_SESSION_TOKEN` when launching the MCP process to bind it to the verified session. Work in the task worktree returned at registration. A host with a standard MCP connector also needs a trusted source of session events to register and track native tasks.

### Register tasks through an MCP client

A connected client can bind a task using native hook credentials or MCP session and turn metadata. Existing Work clients can continue sending `host="chatgpt-work"`. Integrators can change or omit the host display name independently.

The client can provide the following JSON in `tools/call.params._meta` with local stdio calls. The integration supplies the values, so users can ask for tasks in their usual way.

```json
{"pararepo/turn":{"issuer":"com.example.agent","sessionId":"conversation-12","turnId":"turn-5"}}
```

Keep the integration's `issuer` stable through product renames. Reconnecting reuses the session ID. A new user turn gets a new turn ID. Clients can also send `issuer`, `sessionId`, and `turnId` directly. Namespaced clients can pair fields such as `org.example.agent/thread_id` and `org.example.agent/turn_id` without registering a vendor name. For unprefixed fields without an issuer, the MCP initialization field `clientInfo.name` supplies the namespace and should remain stable across updates. Existing Work and OpenAI session and turn fields keep their ledger identities, and previously issued native session credentials retain their task bindings.

The MCP service supplies registration instructions during initialization. Call `pararepo_begin` for a clear new task and `pararepo_context` to resume an existing one. For metadata-bound turns, pass `closeTurn: true` on the final delivery, clarification, or waiting or paused activity call. Keep the turn open while using a user-input tool to collect an inline reply. The result reports whether intake is complete and whether the turn has closed. Use a separate intake review and `pararepo_work_end_turn` when no final operation can close the turn. The service needs access to the project ledger. Identifying the user's turn requires session metadata or a verified native binding in addition to a tool request ID.

## Work across two machines

For a single machine, open the app. To share a repository between machines, choose one as the receiver and pair the other with it once. Both machines keep their own native agents and worktrees. In the commands below, `pararepo` refers to the full path to the app's `Contents/Resources/app/bin/pararepo` or the checkout's `bin/pararepo`.

1. **Allow the source on the receiver.** Run `pararepo allow-source /absolute/path/to/approved-repositories` or `pararepo allow-source https://git.example.org/my-team`. Choose a directory or organization you have permission to maintain. Clients can submit repository identities within that scope. The Git service continues to enforce protected branch permissions and merge rules. If it rejects an update, retain the ready candidate, complete the update through the authorized service, and verify the commit that actually reached the target branch.
2. **Start the shared service.** In the receiver's process environment, set `PARAREPO_READ_TOKEN` and `PARAREPO_WRITE_TOKEN` to two different strong random secrets from your secret manager. With trusted SSH, run `pararepo serve --host 127.0.0.1 --port 47951` on the receiver and `ssh -N -L 47952:127.0.0.1:47951 user@receiver` on the client. For HTTPS, set `PARAREPO_TLS_CERT_FILE` and `PARAREPO_TLS_KEY_FILE` to the certificate and key files. Pass a resolvable certificate-matching hostname to `--host`. The client must trust the issuer. The authenticated port serves authorized project reads and controlled operations. Use each machine's local dashboard to manage its own agent connections.
3. **Pair the client.** In the client process environment, set `PARAREPO_TOKEN` to the write credential issued by the receiver. Run `pararepo pair http://127.0.0.1:47952` for the SSH tunnel or pass the receiver's HTTPS address. Agents then work from the bound shared baseline for authorized projects. A disconnected client retains its known state and can submit for reception after reconnecting. Queue selection and per-repository credential entry are handled by the integration.

The Apple Silicon package has been tested locally with isolated clients, TLS permissions, and the two-machine collaboration protocol. Verify the network, certificates, accounts, and Git branch permissions in your deployment environment. The official Node.js distribution includes npm for offline checks. Supply missing locked dependencies or a trusted cache before verification.

## Run from a development checkout

The installed app is ready to run and includes the runtime source and compiled interface. The following commands are for the full development repository. Install Git and Node.js 22.18 or later. Building the frontend also needs its npm dependencies. You can run an existing `ui/dist` without reinstalling or rebuilding the frontend.

```sh
npm ci --prefix ui
npm run build:ui
npm test
node src/cli.ts serve
```

The server prints the dashboard's local address. The checkout's `bin/pararepo` uses Node from your `PATH`. The packaged executable uses its bundled runtime.

For live frontend development, run `npm ci --prefix ui` once, then `npm run dev`. Visit the printed URL to see edits refresh. With the default data directory, the development page uses the running desktop app's local agent connection settings. Set `PARAREPO_HOME` to use separate test data.

A local repository owner can enable automatic reception with `pararepo auto-receive REPO_ID on`. The local service picks up ready requests and resumes scanning after restart. Use `off` to stop future automatic claims. Both modes use the same reception receipts, conflict worktrees, and recovery process.

## Build a macOS installer

For signed and notarized in-app updates, see [Publishing macOS updates](packaging/UPDATES.md).

Use an Apple Silicon Mac with Xcode Command Line Tools and an arm64 macOS Node.js distribution containing `bin/node`, npm, and the original licenses. Commit your source changes and start from a clean Git checkout with the locked UI dependencies available in the local offline npm cache. Passing a language makes the packager build that edition's interface offline from the pinned commit.

```sh
node scripts/package.mjs --language en --runtime /absolute/path/to/node-distribution
```

Use `--language zh` for a Chinese installer. Each command produces one edition. The DMG filename ends in `-en.dmg` or `-zh.dmg`. The build writes the disk image, checksum, and file manifest to `dist/`. The manifest records the commit, worktree state, bundled Node.js version, and checksums for files inside the app. Use `--format zip` to exercise the older ZIP installation flow. For a local candidate build that reuses an existing `ui/dist`, omit `--language`.

The packager collects files from the declared runtime, host, UI source, build configuration, and `ui/dist` directories without filtering by filename extension. Source inputs from a Git checkout must be tracked. Add new runtime inputs to Git before packaging. The packaging checks the paths, sizes, digests, and executable bits against the app, then remounts the DMG or extracts the ZIP and inspects its contents. A controlled release also verifies the packaging recipe loaded by the controller against its pinned source. If they differ, run the build with the controller from that release's source.

### Package received changes

To install accepted changes on the local machine, register a release task with `pararepo_begin`, `target=release`, and `deliveryRequirement=installed_desktop`.

1. Pin the commits and task list with `pararepo_release_pin`. To select a batch, pass the accepted tasks in `requiredMatrixIds`. Other tasks can continue in their worktrees.
2. Build and verify the DMG with `pararepo_release_build`. Install and launch it, then run `pararepo_release_install_verify` to verify the installed app and its active resources.
3. Use `pararepo_release_show` to inspect the tasks included, work in flight at pinning time, and the installation receipt. Each build receives a distinct release ID, including builds that share a version number.

You can also run `node scripts/package.mjs --scope all-changes` to package a received snapshot directly. The default desktop release and `--scope all-changes` list and wait for tasks with pinned commits but missing reception receipts. Uncommitted work in parallel worktrees can continue. To release in batches, choose the accepted tasks explicitly with `requiredMatrixIds`.

### Publish a shared design or interface

If a task supplies a design or interface for existing product files, declare its stable output key, affected paths, and file qualification in `outputScopes`. Publish the fixed result with `pararepo_result`. Consumers read applicable scopes from `pararepo_begin` or `pararepo_context` and record the producer, revision, output key, qualification, and SHA-256 of the actual file in `dependencies`. Drafts are available during development. Pararepo rechecks affected paths at submission and before acceptance. When a design changes, revise the consuming task and recheck the affected states.

## License

Pararepo's original code is available under the MIT License, including the code at revision `1a8a6295` used for version 0.2.0. Third-party components, fonts, and installation-guide screenshots retain their own licenses. See the [UI notices](ui/licenses/NOTICE.md) and [screenshot license](design/first-open/NOTICE.txt).
