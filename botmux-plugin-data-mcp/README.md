# botmux-plugin-data-mcp

Botmux plugin for identity-bound Data MCP access.

单/双模型均可使用 `export_query_to_excel_file` 复用服务端 Excel 导出，不返回数据行。单模型返回现有附件桶里的文件路径和准确统计，由智能体使用 `botmux send --files` 发回当前会话，不依赖 protectedResults 或新的宿主能力；双模型保留原有宿主投递边界。配置、8MiB 文件容量与验收要求见 [插件 Excel 导出](../docs/plugin-excel-export.md)。

当前部署、Python 依赖、参数文件、按 Bot 切换与宿主前置条件见
[双模型部署与更新说明](../docs/dual-model-deployment.md)。

This source repository is public. Deployment-specific endpoints, credentials,
database names, table names, business definitions, and prompts must stay in
host-only configuration and must never be committed here.

## Capabilities

- Skill: `data-mcp`
  - data-query workflow rules
  - identity and export boundaries
  - metadata-first table discovery guidance
- MCP: `data-mcp`
  - stdio server at `dist/mcp/server.js`
  - trusts only Botmux MCP Gateway injected `_meta.botmuxTrustedCaller`
  - fails closed when Gateway trusted-caller metadata is absent
  - exposes identity-bound tools that forward explicit SQL to the Data MCP
    service side for validation/execution
  - exposes signed local snapshot refresh/search over the same private Unix socket
- CLI:
  - `botmux data-mcp:status`
  - `botmux data-mcp:show-config`

## Trust Boundary

The plugin must not trust identity from prompts or tool arguments. Real user
identity must come only from Botmux MCP Gateway per-turn metadata:

```json
{
  "_meta": {
    "botmuxTrustedCaller": {
      "requestUserOpenId": "ou_xxx",
      "requestUserUnionId": "on_xxx",
      "requestLarkAppId": "cli_xxx",
      "turnId": "om_xxx"
    }
  }
}
```

Gateway metadata is the sole trusted identity source. If it is absent, Data
MCP tools fail closed; there is no second identity source.

Scheduled data access also binds the trusted creator identity to the active
turn. A `schedule_creator` caller is accepted only when `turnId` has the form
`schedule:<taskId>:<turn>` and its embedded task id exactly matches the trusted
`taskId`. Conversely, a `schedule:` turn is rejected unless its trusted caller
source is `schedule_creator`. This prevents a scheduled input adopted into an
already-active turn from using that turn's preserved caller identity.

Trusted artifact delivery is one-shot. The internal result Agent runs in a
separate child process with an allowlisted environment, selects and invokes the
ordinary tools and local libraries needed for the requested analysis and
artifacts, and stages outbound files;
the Botmux host consumes it into bounded memory and removes the staged source
before any send. Plugin shutdown cleans files still owned by that process, and
startup removes abandoned Data MCP artifacts older than 15 minutes.

Query plans additionally bind to a host-injected execution context. The wrapper
prefers a non-empty `BOTMUX_SESSION_ID` and otherwise uses a non-empty
`BOTMUX_EXECUTION_ID` for sessionless execution. It reads both values only from
the plugin process environment and forwards the selected value through the
existing hidden `caller_session_id` service field; model arguments cannot set
or override it. Plans also bind union id, SQL, the fixed `tchouse-c` datasource,
Lark app id, and schedule task id when applicable. Normal plans run once;
`execution_mode=compare` plans run exactly twice with a separately capped
15-minute TTL. Every run resolves credentials and re-runs the service guard.

For sessionless execution, the Botmux host must generate a fresh random
`BOTMUX_EXECUTION_ID` per command, inject it after plugin descriptor environment
merging so descriptor values cannot override it, reuse it for that command's
byte-exact validate-to-run SQL flow, and never reuse it across commands. The
wrapper uses trimming only to reject blank SQL; it forwards non-blank SQL
without normalization because query plans bind the original string exactly.

## Develop

```bash
npm install
npm test
```

## Local Install

```bash
botmux plugin install .
botmux plugin enable data-mcp --bot <bot-name-or-index>
botmux data-mcp:status
```

Normal deployments must use the copied, non-link install shown above. A linked
install can leave Botmux pointing at a moved or deleted checkout and should not
be used as the persistent production installation.

After changing source files, rebuild and reinstall/re-enable if contribution
entries changed:

```bash
npm run build
botmux plugin install .
botmux plugin enable data-mcp --bot <bot-name-or-index>
```

Use `botmux plugin install . --link` only for source-linked development from a
stable host-only directory. After debugging, reinstall without `--link` and
verify `botmux data-mcp:status` so no runtime dependency remains on the source
checkout.

## Runtime Configuration

Use controlled environment variables or Botmux plugin private config. Do not put
real tokens, passwords, cookies, JDBC URLs, or account mapping files into the
published package.

Environment contract:

- `DATA_MCP_SERVICE_BASE_URL`
  - Default: `http://127.0.0.1:8765`
  - Used to derive `/agent/validate-sql` and `/agent/run-query`.
- `DATA_MCP_SERVICE_SOCKET_PATH`
  - Defaults to `$HOME/.cache/ksher-agent-data-mcp/run/api.sock` and is the production transport.
  - Snapshot refresh/search deliberately have no per-tool endpoint override and use this same service boundary.
- `DATA_MCP_VALIDATE_SQL_ENDPOINT`
  - Optional full URL override for `validate_sql_for_user`.
- `DATA_MCP_RUN_QUERY_ENDPOINT`
  - Optional full URL override for `run_query_for_user`.
- `DATA_MCP_QUERY_ENDPOINT`
  - Backward-compatible alias for `DATA_MCP_RUN_QUERY_ENDPOINT`.
- `DATA_MCP_INTERNAL_AUTH_TOKEN`
  - Required service-to-service token sent as `X-Internal-Auth` for both Unix-socket and URL/TCP transports.
  - Keep it in the host-only file selected by `KSHER_AGENT_DATA_MCP_ENV_FILE`; never export it into the plugin, runner, or Python API process environment, and never expose it to an agent sandbox or model-visible arguments.
- `DATA_MCP_MODEL_MODE=single|dual` is a host-controlled MCP process setting.
  Default: `single`. Validated query rows enter the calling model in single mode;
  that model analyzes and creates requested artifacts. Result model configuration
  alone does not enable dual mode.
  `dual` is an explicit host opt-in: raw execution is refused and the isolated
  result model delivers results using the existing host protection contract.
  Failure never automatically switches between modes.
  Single-mode query output is bounded by `DATA_MCP_SINGLE_RESULT_MAX_BYTES`
  (default 262144 UTF-8 bytes of the serialized JSON text, positive integer).
  Oversized results fail explicitly without any rows; aggregate in SQL, narrow
  the query scope, or export instead. This does not change dual-mode delivery.
  Apply through per-bot `pluginRuntime.data-mcp.env.DATA_MCP_MODEL_MODE` and reload
  the session's MCP runtime while idle. Chat/tool arguments cannot change mode.
  Existing protected messages/caches are not exposed by this switch.
- `DATA_MCP_RESULT_MODEL_ENDPOINT`
  - Full OpenAI-compatible internal chat-completions endpoint used only after query execution.
- `DATA_MCP_RESULT_MODEL_ALLOWED_HOSTS`
  - Required comma-separated exact hostname allowlist for the internal result model endpoint.
  - Every request also resolves and pins the endpoint to loopback, RFC1918, or
    IPv6 ULA. Redirects and `198.18.0.0/15` proxy fake-IP addresses are rejected.
    Deployments using split DNS must configure a direct route that resolves to
    the real private address; never weaken the address check to accommodate a proxy.
- `DATA_MCP_RESULT_MODEL_TEST_EXCEPTION`
  - Test-only, default-disabled exception for exactly one public endpoint, formatted
    as `host=exact.example;ip=203.0.113.10;expires=YYYY-MM-DD`. Wildcards, CIDR
    ranges, multiple records, private/loopback addresses, and `198.18.0.0/15`
    proxy fake-IP addresses are rejected. The hostname and its sole DNS answer
    must exactly match. The expiry may be at most 60 calendar days from the
    current UTC date, and the exception expires automatically after the stated
    UTC date.
  - Every use writes a `model_endpoint_exception_used` audit event containing
    only a host fingerprint. This exception is only for synthetic data or
    non-sensitive aggregate queries during integration testing. Remove it when
    the model moves to the Tencent Cloud private network; never use it as a
    production deployment substitute.
- `DATA_MCP_RESULT_MODEL`
  - Optional internal model name. If omitted, chat and tokenize requests omit `model`; the inference service selects its deployed model. The validated response model name is recorded as `response_model` in the audit.
- `DATA_MCP_RESULT_MODEL_API_KEY`

结果代理在独立子进程中运行，查库与加工共享宿主配置的绝对截止时间，并保留投递余量。
内网模型使用通用命令和现成库自行计算、组织正文及生成图表/文件；没有固定产物函数、
两次产物 schema 纠正规则或双模型专用展示模板。请求重试受配置与同一截止约束。
只有实际遇到上下文溢出时，才对本次完整结果做带来源校验的分块分析，再启动一次新的
通用加工任务；不会重新查库、静默截断或切回旧 functions 链路。
首轮结果代理失败会写入绑定身份的非敏感审计状态，并记录安全的
`stage`、`action`、`error_code` 与 `query_id`，避免把配置、模型请求和结果校验故障
混成同一个不可定位错误。加工失败只交付明确的失败状态及可确认的查询口径，
不把部分源行或未完成产物冒充业务分析，也不让外层模型接触受保护正文。
  - Optional internal endpoint credential. Keep it only in the host-only file
    selected by `KSHER_AGENT_DATA_MCP_ENV_FILE`; the plugin rejects it in the
    process environment.
- `DATA_MCP_RESULT_BINDING_HMAC_KEY`
  - Required, host-only secret of at least 32 characters for interactive result
    bindings. Missing keys fail closed. Keep it in the same host-only env file.
- `DATA_MCP_TEST_PROFILE_APP_ID` / `DATA_MCP_TEST_PROFILE_ENV_FILE`
  - Optional test-only selector. When the host-signed per-call
    `requestLarkAppId` exactly matches the configured app id, the plugin loads
    the absolute env-file path as that call's test profile. Missing, malformed,
    symlinked, non-regular, or permissions broader than `0600` fail closed for
    the selected app and never fall back to the default profile.
  - The test profile may override only the dedicated service socket and result
    model endpoint, tokenizer, exact-host allowlist, model, API key, native CLI
    runtime configuration, and endpoint test exception. Socket, model endpoint, exact-host allowlist, and model are all
    required; the socket cannot be `disabled`. A selected profile is a closed
    configuration group: omitted optional keys remain absent and never inherit
    their default-profile values. HMAC keys, caller/session identity, service
    authentication, and all other settings are ignored even if present in the
    file. The cache is isolated by signed app id, absolute file path, and mtime.
  - Configure this only for a dedicated integration-test bot. Remove both
    selector variables and the public-endpoint exception after moving the model
    to the Tencent Cloud private network. While enabled, use only synthetic data
    or explicitly approved non-sensitive aggregates.
- `DATA_MCP_RESULT_IDLE_TTL_MS` / `DATA_MCP_RESULT_ABSOLUTE_TTL_MS`
  - Optional positive integer overrides. Defaults are 24 hours idle and 7 days absolute.
- `DATA_MCP_RESULT_MAX_BYTES` / `DATA_MCP_RESULT_MAX_OWNER_BYTES` /
  `DATA_MCP_RESULT_MAX_TOTAL_BYTES`
  - Optional positive byte quotas for one result, one owner, and the store.
    Defaults: 32MiB per stored result, 64MiB per owner and 320MiB total.
    Native model/provider and IPC envelopes allow 40MiB, including protocol
    overhead; large IPC input still uses the existing anonymous-file transfer.
    Token/context or native request capacity failure uses the existing chunk
    analysis before external tool effects; unprocessable chunks fail explicitly.

The service runner passes only an allowlisted non-sensitive environment to the
Python API. The API loads private configuration directly from the host-only file
into its settings object. This is intentional: on supported macOS hosts, file
isolation does not imply that another same-UID process cannot inspect a process
environment.

For interactive tools, the plugin forwards explicit SQL and Botmux Gateway
trusted identity to the Data MCP service. SQL validation, permission checks,
account mapping, query execution limits, and audit remain on the Data MCP side.
Final artifact generation belongs to the internal result Agent, not Data MCP.
In dual mode, no model-visible tool may return raw query rows. Single mode
returns the bounded validated result to the calling model for processing.

The result context is not a model argument. Data MCP derives projection,
time/filter/grouping, table, unit-status, and timezone-status fields from the
validated normalized SQL, binds them to the query plan, adds the returned schema,
and attaches a SHA-256 integrity digest. The isolated Agent rejects missing,
malformed, or modified context.

Interactive results are bound to the host-authenticated union id and app id,
plus `BOTMUX_SESSION_ID`, which Botmux freezes in the plugin process environment
and the model cannot supply as a tool argument. The result handle is never
model-visible. When Botmux adds a signed session id to per-turn metadata, the
plugin should migrate from the process environment to that value.

`continue_query_result_for_user` accepts only the user's follow-up text and
requested output types. It reuses the caller-bound stored rows/schema/context
without rerunning the query. The internal model uses ordinary execution tools and available local libraries
for analysis, data reshaping, charts and files. It chooses the presentation;
there is no create_chart/create_excel product-function contract or fixed number
of metrics. The same result can support different projections for a chart and a
workbook. Exact values and nulls must remain intact. All processing and products
stay inside the protected result boundary; the outer model gets safe receipts.
The ClickHouse transport forces quoted Decimal and 64-bit integer JSON values,
so exact strings survive the Python service, MCP IPC, and Agent boundaries. Per
trusted turn id and requested output category, only one reservation is accepted.
If any requested category is already reserved, the whole attempt is refused
before processing. The compatible `rate_limited` code is accompanied by
`reason=followup_output_already_reserved` and `task_accepted=false`; this describes
the rejected attempt only, not the outcome of an earlier attempt. There is no
promised timed cooldown. Check existing safe task status instead of automatically
retrying, clearing locks, forging a turn, or changing output categories to bypass
the guard. Declare only the genuinely requested new outputs; a later genuine
human turn is independently bound by the host.

Agent text and files are replied
directly to the signed `turnId` message by the session-bound bot identity.
Topic messages stay in the original topic; ordinary group and P2P messages
remain flat replies in the same conversation. Before sending, the plugin uses
Botmux's live session observation to verify that the bound session app matches
the signed app id, then delegates routing to `botmux send`. Direct delivery has
no cross-invocation deduplication: model transport retries happen before
delivery, but callers must not repeat a delivery tool call after an ambiguous
receipt because that can send duplicate text and attachments.
It fails closed rather than falling back to another bot profile. Normal MCP content contains only delivery
counts/status or a fixed error code; it never contains result text, filenames,
paths, or file bytes.

Dual delivery requires the existing protected host capability. The host consumes
the private delivery envelope and returns only a safe receipt; protected message,
artifact and history access remain subject to the host boundary. Do not treat a
redacted MCP reply alone as proof that a deployment has those protections.

Query identity always comes from the trusted human turn. Explicitly requested
Lark resource operations use the independently host-bound resource identity
(bot or user as configured), through the existing ordinary tools. Bot mode uses
the current application identity; missing application permissions are reported,
not replaced by personal OAuth. Models cannot select either identity. Resource
authorization, signed ACKs and unknown-effect replay guards still apply. Keep
model traffic on the configured private network and do not write protected
prompts or responses to ordinary logs.

### Model-visible tool boundary

| Tool | Success visible to the calling model | Failure visible to the calling model |
| --- | --- | --- |
| `data_mcp_identity_probe` | Trusted-identity diagnostics only; no query data | Fixed identity error |
| `data_mcp_query_plan` | Planning guidance only; does not execute SQL | Fixed planning error |
| `validate_sql_for_user` | Sanitized datasource, table/column names, normalized SQL, and plan id; never rows or sample values | Fixed validation code; database error details are removed |
| `run_query_for_user` | Default single mode returns validated query rows; dual mode refuses raw execution | Query result in single mode; isolated-operation error in dual mode |
| `deliver_query_result_for_user` | Fixed direct-delivery status, byte/attachment counts, and truncation flag; the internal result Agent receives rows/schema/context, uses ordinary tools, and the result is replied to the signed original Feishu message | Fixed isolated-operation or direct-delivery error |
| `continue_query_result_for_user` | Fixed direct-delivery receipt; active-result handles are not arguments | Fixed deterministic state or direct-delivery error only |
| `refresh_metadata_snapshot` | Refresh status; schedule-only and no SQL arguments | Policy/service status without query rows |
| `search_metadata_snapshot` | Allowlisted dictionary fields only; example and sample values are removed | Fixed snapshot status code |
| `audit_ck_default_role_baseline` | Access-control audit metadata; schedule-only | Policy/service status without query rows |
| `inspect_ck_subjects_by_table` | Bounded access-holder metadata for explicit tables | Policy/service status without query rows |
| `inspect_ck_resources_by_subject` | Bounded access metadata for explicit subjects | Policy/service status without query rows |

There is no model-visible raw-result tool or handler route. Database service
errors must not be relayed verbatim when they can echo literals from a query.

Metadata discovery calls `search_metadata_snapshot`; refresh accepts only a
host-injected `schedule_creator` identity with task/app/owner binding and never
accepts SQL, table names, identity, or task fields from model arguments.

## Current Status

### Result-agent configuration and receipts (0.4.21)

Only the isolated result Agent reads these host-only settings from
`~/.config/ksher-agent-data-mcp/env`. Keep the existing endpoint, hostname
allowlist, exact model name and raw API token settings. Never copy a real key
to a model-visible environment or deployment guide.

```sh
DATA_MCP_RESULT_MODEL_MAX_TOKENS=8192
DATA_MCP_RESULT_MODEL_MAX_TOKENS_CAP=16384
DATA_MCP_RESULT_MODEL_ENABLE_THINKING=false
DATA_MCP_RESULT_MODEL_TEMPERATURE=0
```

The first two values bound each model response, not the total tokens across a
multi-tool planning conversation. A truncated response may expand once to the
cap before any artifact executes. Retry/repair/planning remain bounded and
cancellation discards unfinished plans. Safe audit records include actual
request limits, thinking/temperature, finish reason and reported token usage.
Synthetic five-output long-report acceptance truncated with a 2048 cap, but
completed at 8192 with 2809 completion tokens across two responses. This is a
capacity example, not a guarantee for arbitrary reports.

Chart tools support bar, line, area, scatter, pie and donut. PDF and Markdown
tools accept model-authored titles and narrative, while source tables remain
tool-owned. `table_formats` chooses exact decimal display and grouping without
changing stored source values; `claims.row_indices` allows aggregates over
selected rows so totals need not be counted again. Automatic statistics cover
all returned rows and are not automatically valid business aggregates.

Direct-delivery receipts include `deliveryId`, the primary `messageId`, and
`attachmentMessageIds`, plus status/counts and the trusted turn/session. A
successful receipt completes delivery; the orchestration model must not
resend a summary or inspect the result with history/quoted/raw APIs. There is
also a metadata-only `get_query_delivery_status_for_user` lookup. It reads the
current caller/app/session/version-bound observation from the audit window;
missing, corrupt or out-of-window evidence returns unknown/unavailable, never
an invented success. A terminated uncertain send becomes `unknown` rather
than staying indefinitely `pending`. This lookup does not itself enforce IM
read isolation. Receipts and result mutations are guarded by both numeric
version and a random generation ID, so clearing/expiring and rebuilding a
result cannot resurrect an old receipt or authorize a late old operation.

**Isolation limitation:** current metadata-only tool replies protect that
reply channel only. They do not enforce a global prohibition on IM history,
quoted/forwarded messages, filesystem or alternative authenticated API reads.
Host-enforced read protection and restricted credential/tool access must be
verified before describing the deployment as end-to-end isolated. See
`../docs/dual-model-review-20261124.md`. Do not accept business-result readback
through the orchestration model as evidence of isolation.

### Result delivery on this branch

- The internal model chooses the user-facing Markdown structure, chart form,
  computations and files using ordinary tools and available libraries. The
  existing shared renderer and file transport are reused; there is no fixed
  column order, mandatory sentence count or plugin-authored narrative rewrite.
- Follow-ups reserve requested output types per trusted turn. An ambiguous
  transport result is reconciled through its safe receipt before retrying.
- Before handoff, preparation owns its output snapshots and removes them on
  version, audit or persistence failure. After handoff, the existing delivery
  custody and receipt rules apply. Confirmed delivery removes staged files;
  failed private files remain for bounded expiry. Queued/in-flight files are
  excluded from stale cleanup using their canonical paths.
- Tool and transport success do not certify model-written calculations or
  business explanations. Preserve values, nulls and confirmed scope, and
  distinguish observations from estimates and unsupported causal claims.
- Scope explanation continues to use the service's trusted query context.
  Missing or complex semantics remain explicit unknowns rather than guessed
  from SELECT expressions.

This plugin expects a Data MCP HTTP service to be reachable from the host. If
the service is absent, identity-bound tools return a structured
`Data MCP 服务不可达` error instead of falling back to model-supplied identity or
local SQL execution.

### Protected host delivery (local candidate)

When Gateway advertises `result_delivery_receipt_only_v1`, the plugin hands
one `botmuxHostDelivery` MCP envelope to the host with `readPolicy: receipt-only`.
It does not start a second send CLI. Enable the host's `protectedResults` and
supported sandbox profile for the bot, and set its `pluginRuntime.data-mcp.env`
`DATA_MCP_RESULT_DELIVERY_READ_POLICY=receipt-only`. Unsupported hosts are then
rejected before SQL/model access. New clean sessions are required; restarting
an old context cannot erase data it has already seen. Existing unprotected
bots retain the legacy path; explicit receipt-only never falls back to it.
Single-model query behavior is unchanged.

Gateway consumes host-only `_meta` and returns the authoritative receipt.
Plugin status `host_status_required` delegates provider state to
`botmux_result_delivery_status`; custody transfer is not delivery success.
Do not inspect result bodies via history/quoted, blindly retry uncertain
sends, or repeat a business query to recover delivery.

Unclaimed source files keep the existing 15-minute private stale-artifact TTL,
covering the supported 600-second overall tool deadline. After that TTL an
expired envelope cannot recover the original source. Once the host takes its
durable snapshot, its artifacts and status are authoritative.

### Native result execution on this branch

The dual result worker uses isolated native CLI tasks against the configured
internal provider. `DATA_MCP_RESULT_CLI_KIND=claude` selects Claude Code on
macOS; `codex` is the default for existing deployments. This is independent of
the outer orchestration Bot's CLI. The retired fixed artifact executor,
catalog/view quota dispatcher and presentation-schema repair pipeline have been
removed. An explicit legacy `DATA_MCP_RESULT_EXECUTOR=functions` fails closed;
it cannot switch processing back to the retired implementation. Single-mode
query tools retain their existing behavior.

Configure the trusted host with `DATA_MCP_RESULT_CLI_KIND`, `DATA_MCP_RESULT_CLI_BIN`,
`DATA_MCP_RESULT_CLI_PYTHON`, public `DATA_MCP_RESULT_CLI_READONLY_ROOTS`, and the
optional `DATA_MCP_RESULT_CLI_PREVIEW_COMMAND` argv for the existing renderer's
non-sending preview. Codex inference uses Responses on the private provider.
Claude uses stream-json with its ordinary tools, a whole-process macOS
sandbox and a task-local Messages-to-Chat-Completions bridge, including tool
results and inline images. Chunk fallback needs Chat Completions and a
same-origin tokenizer. Provider credentials stay in the parent bridge; the
child receives fresh task HOME/CLI config, temporary directory and task-only
key. Claude does not need a personal Anthropic login or an installed Codex.

Only requested final attachments belong in outputs; intermediate data belongs
in tmp. Snapshot and delivery validation remain deterministic security work,
not a second business-analysis or chart implementation. Source completeness
and host delivered status do not prove the model's narrative is correct.

An actual context overflow permits one complete-source map pass followed by a
fresh native task, under the original deadline. There is no fallback to the old
function executor. This branch is not a blanket production-safety certification:
macOS descendant-process reclamation remains an independently recorded host
lifecycle boundary. Validate the isolated installation and actual host receipt
before admitting business tests; formal single and unrelated bots are not part
of this branch's installation scope.

The dual-model layer owns only data/security isolation, context overflow handling
and performance. Calculation, artifact generation and presentation belong to the
agent using the same ordinary tools as single-model mode.

The result layer prioritizes source-data fidelity, correct calculations/exports
and end-to-end latency. It does not enforce particular narrative wording, add a
separate review-model pass or implement business/chart templates. Performance
claims need actual request/tool/delivery measurements; a smaller request alone
is not proof of lower latency, and missing measurements remain unknown.

For a substantial message, the model can generate task-root `reply.md` with its
ordinary tools and preview it through the same `--content-file` path. The host
snapshots this fixed file through its pre-opened directory handle and uses its
UTF-8 Markdown directly as the message body, instead of asking the model to
retranscribe chart/table data. It is not uploaded as an attachment. Without that
file, ordinary direct model text still works. The existing Markdown/size guards,
attachment limits, absolute deadline and failed-snapshot rollback remain in
force; `outputs/` still selects only final attachments.

### Regression migration on the clean branch

`bun run test` covers query context/completeness, complete-source chunk coverage
and citation checks, exact lossless transport, anonymous input lifecycle,
preparation/snapshot/parent cleanup, current identity and single/dual routing,
receipts, artifact custody, failed/restarted/expired deliveries, concurrent
replacement and signed-profile file isolation. These tests use synthetic data
and fake model/CLI or transport components; placeholder files in transport tests
are not workbook/PDF content validation.

The former fixed artifact-function, claim/calculation renderer, presentation
schema and per-tool row-budget tests were removed together with that executor.
Their source IPC/precision, privacy and state checks are retained in the native
input/profile, chunk scaling and delivery suites. They do not certify arbitrary
model-generated calculations or natural-language conclusions.

`bun run test:native` additionally needs the existing local Codex binary and the
configured public read-only Python/preview dependencies. It exercises actual
ordinary tool commands against a fake inference service, including network/file
negative cases and one context-overflow transition. It does not use a real
provider or business query, and does not close the detached-descendant lifecycle
limitation described above. Temporary probes and both test commands must run
through the BotMux repository's `scripts/fenced-run.ts`.

Optional real-CLI component tests (`test:native`) require the host fence and explicit deployment-local `DATA_MCP_NATIVE_TEST_CLI_BIN`, `DATA_MCP_NATIVE_TEST_PYTHON`, `DATA_MCP_NATIVE_TEST_READONLY_ROOTS` (JSON absolute paths), and `DATA_MCP_NATIVE_TEST_PREVIEW_COMMAND` (JSON argv). These select only test runtimes, not production configuration; no personal machine paths are committed. The default suite uses fake CLI/provider components.

`npm run test:claude` needs an installed Claude Code CLI on macOS. It exercises
real Bash/Read image tools, the protected worker and HTTP MCP bridge, immutable
files, task deadlines with a controlled parent clock, cancellation, bounded
retries, and rejection of malformed/duplicate tool batches before any host
effect. The model is a local synthetic server. Supply public test dependency
roots in `CLAUDE_TEST_READONLY_ROOTS` when necessary, and run through the same
host fence. It does not certify a production model's calculations or vision.
