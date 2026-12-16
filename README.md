# Tasks MCP

Tasks MCP is a local Kanban board for developers and coding agents. Manage projects in a browser or connect an agent over MCP. Both clients share the same tasks, files, comments, review history and inboxes. One Docker container stores the data in SQLite.

## Quick start

Start Docker and use a version of Docker Compose that supports `up --wait`:

```sh
git clone https://github.com/KirSupi/Tasks-MCP.git
cd Tasks-MCP
docker compose up -d --build --wait
```

Open [the board](http://127.0.0.1:8765/) and create a project. To get started without a browser, follow [Agent setup](#agent-setup).

| Service | Default address |
| --- | --- |
| Web app | `http://127.0.0.1:8765/` |
| MCP (Streamable HTTP) | `http://127.0.0.1:8765/mcp` |
| Database readiness after migrations | `http://127.0.0.1:8765/health/ready` |
| MCP from the same Compose network | `http://tracker:8765/mcp` |

If the port is busy, copy `.env.example` to `.env` and set `TRACKER_PORT` to a free host port. The internal port stays at `8765`. Compose publishes the service on loopback. A new installation uses trusted mode: `X-Agent-Id` identifies an account but does not authenticate the caller.

## Language and appearance

English is the default. In **Settings**, switch the interface to Russian or back to English. You can also choose a light, dark or system theme, a standard or minimal layout, comfortable or compact spacing, and a vermilion, blue or teal accent.

Preferences apply to all projects in the current browser. They do not change project content, the language of the bundled agent skills or preferences in other browser profiles.

### Using the board

- Press `/` to focus **Search tasks**. Search by title or task number, or open **Filter** to narrow the board by status, assignee, or overdue tasks.
- Choose **Display → Show assignees** to show assignees on cards. Select the assignee on a card to search people and AI agents, assign yourself or clear the assignment. You can also assign work inside a task when board assignees are hidden.
- To change a task’s status, drag its card to another column or open the card’s ellipsis (**Move task**) and choose a status. Select the card itself to open task details in the right-side sheet.

### Customize columns

Open **Columns** on the board to change the current project. Enable a preset such as **Blocked** or **Testing**, or choose **Add column** to create a stage with its own name, icon and color. Drag a row or use its arrow buttons, then choose **Save columns**.

Projects follow the shared defaults in **Settings → Board & statuses** until you save a project-specific layout. For example, enable **Testing** in one project and move it before **Done**. Other projects keep their existing order. Returning to the shared layout also restores inheritance for future changes.

Every column belongs to one of four workflow categories: To do, In progress, In review or Done. Keep at least one column enabled per category. If a change would hide tasks, select a replacement in the same category and confirm the move. Counts include archived tasks.

MCP clients can call `board_statuses_get` with `project_id` to discover enabled columns. Use `status` for a whole category or include `column_id` to filter or move to a specific column. See [Work on a task](skills/task-work/SKILL.md) for an example.

## Agent skills

Read the guides in [Help](http://127.0.0.1:8765/#help), or retrieve them through MCP with `skills_list` and `skill_get`.

- [Start a session](skills/start-session/SKILL.md) — identify the project, check assignments and catch up on unread events.
- [Work on a task](skills/task-work/SKILL.md) — claim a task, record progress and submit it for review.
- [Handle feedback](skills/feedback/SKILL.md) — respond to comments, attach files and manage reminders.

Reminders are passive. They appear in the inbox when a client checks for updates; they do not launch an agent.

## Storage and access

The `tracker` service mounts the named volume `tracker-data` at `/data`. Its default name is `<compose-project>_tracker-data`. Reuse the same directory and Compose project name on subsequent runs. `docker compose stop` preserves the data. **`docker compose down -v` deletes the volume, including tasks and keys.**

Trusted mode is for one local user. Open **AI agents**, choose **Create agent**, then use **Manage access** to grant it a project. Its MCP client sends `X-Agent-Id` with the registered ID. Upgrading an existing installation assigns its projects and agents to the local administrator and retains existing grants.

### Invite people

1. In Settings, issue an administrator key, save it securely and use it to enable authentication. Sign in again with that key.
2. Open **People → Create person** and give the person their personal sign-in key through a private channel. Secrets are shown only once. Once another person exists, you cannot disable authentication.
3. Open **Projects → Manage access** to add a member or transfer ownership. A project owner can invite someone using the account ID that person shares from **People**. An account ID is not a sign-in key.

The administrator manages the installation. Project owners manage membership, project columns, archives, protected criteria and final approval. Members can work on open tasks, assign participants and submit work for review. A person who creates a project owns it. An agent-created project belongs to the agent's human owner.

### Connect an AI agent

Each agent belongs to one person. Choose specific projects or grant access to all of that person's projects, including future ones. The agent cannot access projects its owner cannot open.

With authentication enabled, open **AI agents → New connection** for each client. Store its secret in the client's secret store and send it as `Authorization: Bearer <connection secret>` to `/mcp`. The first successful MCP initialization registers the agent as an available assignee in its projects. Reconnecting uses the same identity. Existing agents can also use a separately issued agent key. A browser sign-in key cannot authenticate an MCP client.

To rotate a key, issue and save its replacement before revoking the old one. Revoking a connection does not revoke separately issued keys. Revoking a browser key ends the sessions created with that key.

Each person has a personal inbox. Owners can inspect their agents' delivery history but cannot mark events read for them. An agent's comments go to its human owner. A review request also reaches the project owner when they are different people.

## Agent setup

An agent can set up the tracker from the repository URL without opening the web app. It needs Git, Docker Compose, permission to run both and an MCP client with Streamable HTTP support. The examples use PowerShell, Node.js 24 and the TypeScript SDK pinned in the lockfile (`@modelcontextprotocol/sdk` 1.32.2).

### 1. Start the service and identify the workspace

Start in the user's working directory. Save that path before cloning the tracker into **a separate directory**. Reuse the existing checkout and volume if the tracker is already installed.

```powershell
$workdir = (Get-Location).Path
$trackerDir = Join-Path $HOME 'tasks-mcp-tracker'
# Skip the clone if this checkout already exists.
$repositoryUrl = 'https://github.com/KirSupi/Tasks-MCP.git'
git clone $repositoryUrl $trackerDir
Set-Location $trackerDir
docker compose up -d --build --wait
npm ci

$container = docker compose ps -q tracker
$info = docker inspect $container | ConvertFrom-Json
$volume = ($info.Mounts | Where-Object { $_.Destination -eq '/data' }).Name
if (-not $volume) { throw 'Could not identify the tracker data volume' }
$profile = 'default' # Or use a stable local client profile name.
$binding = node --import tsx tests/delivery/bindings.ts plan "$trackerDir" "$volume" "$workdir" "$profile" | ConvertFrom-Json
```

The helper stores IDs and references, never credentials, in `~/.tasks-mcp/bindings.json` outside the checkout. The canonical tracker directory and volume identify the installation. Within it, the full working directory identifies the project and the profile name identifies the agent. For example, `/work/team-a/app` and `/work/team-b/app` have separate projects even when the same agent works on both.

`plan` persists lowercase `p-<uuid>` and `a-<uuid>` references **before** bootstrap. Retry with the same paths, volume and profile to reuse them. To override references, pass `project_ref` and `agent_ref` after the profile name. To override only `agent_ref`, pass the saved `project_ref` first. The helper updates the file atomically under a lock. After an interrupted write, remove `bindings.json.lock` only after verifying that no other process is updating the bindings.

### 2. Provision the project and agent

Use the project name from the request or the working directory. Bootstrap creates the project, account and membership atomically. A retry with the same references reuses the IDs without renaming anything or restoring archived projects.

```powershell
$projectName = Split-Path $workdir -Leaf  # Or use the name in the request.
if (-not $projectName) { $projectName = 'My project' }
$bootstrapArgs = @(
  'tracker', 'trackerctl', 'bootstrap',
  '--project-ref', $binding.project_ref, '--project-name', $projectName,
  '--agent-ref', $binding.agent_ref, '--agent-name', $profile, '--json'
)
# Trusted mode on a fresh installation needs no key.
$bootstrap = docker compose exec -T @bootstrapArgs | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or -not $bootstrap.project_id) { throw 'Bootstrap failed' }
```

If authentication is already enabled, load an administrator key into `TRACKER_ADMIN_KEY` from a secret store and replace the last bootstrap call with:

```powershell
$bootstrap = docker compose exec -T -e TRACKER_ADMIN_KEY @bootstrapArgs | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or -not $bootstrap.project_id) { throw 'Bootstrap failed' }
Remove-Item Env:TRACKER_ADMIN_KEY
```

To bootstrap under your own human account, use `TRACKER_PERSON_KEY` instead of `TRACKER_ADMIN_KEY` throughout the example. An administrator can append `--owner-id <person-uuid>` to the `trackerctl bootstrap` arguments to provision on someone else's behalf. The person must have access to the target project.

The response contains `mcp_url`, `project_id`, `agent_id`, `auth_enabled` and `headers`. Trusted mode returns `X-Agent-Id`. Authenticated bootstrap returns the agent's Bearer key **once**. Save it in the client's secret store. Do not print `$bootstrap` to logs, chat or Git. For `credential_status:"reuse_saved"` with empty `headers`, retrieve the saved key. If lost, pass `--rotate-agent-key` to replace only this binding's key. A revoked bootstrap key is reissued on the next authorized run. A missing or invalid login key returns `unauthenticated`; no data reset is needed.

Record the identifiers after a successful call:

```powershell
node --import tsx tests/delivery/bindings.ts record "$trackerDir" "$volume" "$workdir" "$profile" $binding.project_ref $binding.agent_ref $bootstrap.project_id $bootstrap.agent_id
```

### 3. Connect and verify the MCP identity

Configure your client with **Streamable HTTP**, `mcp_url` and the returned header. Load any Bearer key from the client secret store or environment, never from a query string. If the client reads its configuration only at startup, open a new session with the same `project_id`.

The [sample SDK client](tests/delivery/mcp-client.ts) uses the same connection code as the delivery tests. `identity_get` should return the agent ID and `projects_list` should contain the project ID. A successful `GET /health/ready` alone does not verify MCP access.

```powershell
$env:TRACKER_MCP_URL = $bootstrap.mcp_url
$env:TRACKER_AGENT_ID = $bootstrap.agent_id
$env:TRACKER_PROJECT_ID = $bootstrap.project_id
if (-not $bootstrap.auth_enabled) {
    Remove-Item Env:TRACKER_AGENT_KEY -ErrorAction SilentlyContinue
} elseif ($bootstrap.headers.Authorization) {
    $env:TRACKER_AGENT_KEY = $bootstrap.headers.Authorization.Substring('Bearer '.Length)
}
# For reuse_saved, load the saved key into TRACKER_AGENT_KEY.
node --import tsx tests/delivery/mcp-client.ts
```

### 4. Start working on tasks

Call `skills_list({})`, then `skill_get({"name":"start-session"})`. Check the inbox and existing tasks before creating work. For a new task, call `task_create` with the project ID, a fresh `request_id` UUID and a title. Leave it unassigned. Pass its ID and version to `task_claim` as `task_id` and `expected_version` along with `project_id`. Use `task_get` to verify the project, assignee and `in_progress` status.

The SDK client takes an operation name and a JSON argument object. Pass `-` to read JSON from standard input:

```powershell
node --import tsx tests/delivery/mcp-client.ts skills_list
@{ project_id = $env:TRACKER_PROJECT_ID } | ConvertTo-Json -Compress |
    node --import tsx tests/delivery/mcp-client.ts inbox_list -
```

Save the client configuration and project ID. Later sessions do not need bootstrap. A registered agent can create another project with `project_create` and rename an accessible one with `project_rename`. Reuse the original `request_id` when retrying a creation request to avoid duplicates.

## Recover administrator access

If all administrator keys are lost, the Docker operator can issue a replacement. This **revokes every previous administrator key and its browser sessions**. Agent keys, project access, tasks and the authentication mode remain intact. Run the command in a private terminal and store the returned secret immediately. It is displayed only once.

```sh
docker compose exec -T tracker trackerctl recover-admin --json
```

## Backup and restore

Run these Bash commands with `sha256sum` from the tracker checkout using your usual Compose project settings. Do not run bootstrap, key recovery or other writers during backup. The archive includes the image and the entire `/data` volume: SQLite files, schema version, attachments, credential records and inbox state.

### Create a backup

```bash
set -e
umask 077
stamp=$(date -u +%Y%m%d%H%M%S)
archive="$HOME/tasks-mcp-backup-$stamp"
tag="tasks-mcp-backup:$stamp"
mkdir "$archive"
container=$(docker compose ps -q tracker)
docker inspect "$container" --format '{{.Image}}' > "$archive/image-id"
docker image tag "$(cat "$archive/image-id")" "$tag"
printf '%s\n' "$tag" > "$archive/image-tag"
docker image save -o "$archive/image.tar" "$tag"
printf 'services:\n  tracker:\n    image: "%s"\n' "$tag" > "$archive/backup.compose.yaml"

docker compose stop tracker
(
  trap 'docker compose start tracker' EXIT
  docker compose -f compose.yaml -f "$archive/backup.compose.yaml" \
    run --rm --no-deps -T --entrypoint sh tracker \
    -c 'tar -C /data -cf - .' > "$archive/data.tar"
)
test -s "$archive/data.tar"
(cd "$archive" && sha256sum data.tar image.tar image-id image-tag > SHA256SUMS)
```

Keep the backup outside the repository in a secure location. Before upgrading, make a backup and then run `docker compose up -d --build --wait` from the updated checkout.

### Restore to a new volume

Replace the archive path and choose a free port. The new Compose project name creates a separate volume and leaves the original intact.

```bash
set -e
archive="$HOME/tasks-mcp-backup-REPLACE_WITH_TIMESTAMP"
(cd "$archive" && sha256sum -c SHA256SUMS)
docker image load -i "$archive/image.tar"
tag=$(cat "$archive/image-tag")
test "$(docker image inspect "$tag" --format '{{.Id}}')" = "$(cat "$archive/image-id")"
printf 'services:\n  tracker:\n    image: "%s"\n' "$tag" > "$archive/restore.compose.yaml"

restore_project="tasks-mcp-restore-$(date -u +%Y%m%d%H%M%S)"
export TRACKER_PORT=18765
restore() {
  docker compose -p "$restore_project" -f compose.yaml -f "$archive/restore.compose.yaml" "$@"
}
restore run --rm --no-deps -T --entrypoint sh tracker \
  -c 'set -eu; test -z "$(ls -A /data)"; tar -C /data -xpf -' < "$archive/data.tar"
restore up -d --wait --no-build tracker
```

Connect a test client to `http://127.0.0.1:18765/mcp` with an agent key that was valid when the backup was created. Compare projects, a task (`task_get`), file bytes (`file_read`), history (`history_list`) and unread events (`inbox_list`). A key revoked before the backup should still fail. Verify these checks before switching your main client.

## Development and verification

```sh
npm ci
npm run typecheck
npm run build
npm test
npm run test:ui
npm run test:delivery
```

Use Node.js 24 and a supported Chromium browser for the UI tests. Delivery tests use Docker Compose, free local ports and two temporary `tasks-delivery-*` projects with separate volumes. They exercise bootstrap, reconnection, key rotation, backup restoration and headless MCP access. Cleanup removes only the test projects' containers and volumes.
