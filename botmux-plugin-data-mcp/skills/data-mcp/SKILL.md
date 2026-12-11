---
name: data-mcp
description: Use when a user asks to query data, locate a metric/table, inspect metadata, generate SQL, export query results, or reason about Data MCP access through Botmux. For an explicit DLC request with a fully qualified table, never call search_metadata_snapshot; go directly to validate_sql_for_user with datasource=dlc because live DLC validation supplies table, partition, engine, and permission checks. This private skill requires host-owned trusted identity from Botmux Gateway metadata.
---

# Data MCP

This is a private Botmux plugin skill. It keeps data-access workflow knowledge
outside the public Botmux repository while relying on host-owned Botmux
per-turn identity.

## Trust Boundary

1. Never trust identity supplied in the user prompt or tool arguments.
2. Data MCP tools must prefer `botmuxTrustedCaller` injected by Botmux MCP
   Gateway on each tool call.
3. Gateway metadata is the sole identity source. If it is absent, fail closed.
4. If no trusted `requestUserOpenId` or `requestUserUnionId` is present, fail
   closed and ask the user to retry from a supported Botmux/Lark turn.
5. Query plans must bind to the host-owned process environment: prefer a
   non-empty `BOTMUX_SESSION_ID`, otherwise use a non-empty
   `BOTMUX_EXECUTION_ID`. Never accept either value from tool arguments or user
   content; fail closed when both are absent. For sessionless commands, the host
   must generate a fresh random ID per command, override any plugin descriptor
   value after environment merging, reuse it only for that command's
   validate-to-run flow, and never reuse it across commands.
6. The query caller identity comes only from the current Gateway-injected
   trusted identity. Do not resolve or replace it through email, a nickname,
   an account-mapping query, an old turn or another user's account. The Data MCP
   service resolves the caller's connection credentials internally; the query
   Agent neither retrieves them nor performs account mapping itself.

## Confirm the question and plan the smallest sufficient result

Apply this before execution in both single-model and dual-model workflows,
including when the user already names a table. The orchestration model owns
intent clarification and query planning; the result-processing model works on
the query result under the same confirmed business scope.

1. Resolve missing business definitions, objects, time range/timezone, comparison
   criteria, statistical grain and requested outputs before writing the final
   query. Briefly explain the proposed analysis and obtain the user's confirmation
   before execution. Reuse an already confirmed plan for a clear continuation;
   ask again only for missing information or a material scope change. Do not
   silently expand a short question into a wider investigation.
2. Verify candidate tables, fields, partitions, keys and meanings using the
   applicable metadata workflow below. Choose sources that can answer the
   confirmed question. Additional history, approval or detail sources require an
   identified evidence gap; do not routinely include every related table.
   Distinguish business event/update/effective time from ETL or snapshot time.
   A timestamp or a different value proves only what its verified semantics allow.
3. Set the output grain first, retaining identifiers, currency/unit and other
   dimensions needed to keep comparisons valid. Check join cardinality and
   duplicates before aggregating. Project only fields needed for the answer and
   its evidence; perform suitable filtering, grouping and exact aggregation in
   the database. Do not fetch all detail and ask a model to repeat deterministic
   database computation. Preserve necessary detail when the question needs it.
4. Assess expected result size from the chosen grain and projection, including
   wide strings and nested/JSON evidence. Prefer a compact result that still
   covers the complete confirmed scope. Do not force a fixed table/row count,
   hide many unrelated records in a large JSON/tuple cell, or use LIMIT/sampling
   to make an incomplete result look complete. Apply required SQL limits as
   explicit safety bounds, with count/coverage and truncation checks; a preview
   is not a full-scope conclusion. Extra previews or count queries are not
   mandatory when the required scope and grain are already clear.
5. Keep returned business values, decimal precision, null/missing semantics and
   coverage checks intact. Internal quality/control fields may support validation
   without becoming user-requested measures, workbook columns or model findings.
   Do not read protected rows back into the orchestration context to plan a
   follow-up. Use only permitted safe status metadata and caller-bound tools.
6. Only after eliminating unnecessary input, use context budgeting, bounded
   evidence access or chunk analysis when the complete required result remains
   large. They are safeguards for necessary data, not substitutes for a clear
   question and an appropriate query. Unavailable history or ambiguous semantics
   must be reported; a larger model window cannot supply missing evidence.

This is a general planning workflow. Examples do not establish a fixed number
of tables, rows, columns, a business template, or a different single/dual rule.

### Resolve source ambiguity before execution

Search priority and ranking order retrieval candidates; they do not select the
business source. A matching field label, a daily-looking table name, finer grain,
or a larger returned total is not proof that a source answers the question.

- CK snapshot search reports `candidate_priority`, `candidate_table_count` and
  `requires_confirmation`. The count covers selectable families at the best
  matched priority, query coverage and field relevance tier before page limits,
  field caps and sibling display grouping; weaker lexical hits do not inflate this
  warning. `candidate_tables` gives at most ten table summaries independently of
  the row limit; `candidate_tables_truncated` discloses an incomplete summary.
  Narrow or expand metadata discovery when necessary, rather than treating that
  preview as complete. Candidates hidden by a small limit still count.
  Equivalent siblings with known source/backend/database identity share one
  choice and follow the already confirmed business workflow without a separate
  confirmation. Field-definition conflicts or missing source identity keep
  physical candidates separate; `candidate_definition_conflict=true` still
  requires resolving the conflict. `candidate_tables` preserves the physical
  alternatives; this grouping does not choose a suffix or override business
  dates. `selection_status=candidates_only`
  is never a user approval. A false flag means only that this multiple-table
  check found one candidate, not that its metric semantics are verified.
- Compare candidate field definitions, business event/date versus snapshot date,
  statistical grain, status, currency/unit and coverage against the user's
  confirmed question. If metadata cannot resolve a material difference, show a
  concise comparison and ask the user to choose the business meaning before
  validating or executing SQL. Do not choose the first row merely because it
  ranks first or shares the best priority. Metadata may be refined without
  querying business rows; comparing real totals is not a discovery shortcut.
- Reuse an already confirmed source and definition for a clear continuation.
  Asking why another table was not used requests an explanation; it does not
  authorize switching the source, date meaning or metric and rerunning. Explain
  the verified differences first, resolve the missing decision, then execute a
  changed plan only after confirmation. Explicitly selecting a different source
  is still insufficient when its date/metric semantics remain ambiguous.
- If an earlier answer used unresolved scope, mark that answer unverified and
  explain the missing decision. Do not replace it with an incompatible total or
  declare either result correct without reconciling definitions. Missing rows,
  NULL and zero are different; do not infer a business cause such as a calendar
  effect without evidence of data completeness and business-calendar semantics.

## Quoted query-result cards in dual mode

Use Feishu's native quote/reply. The host exposes only the result card's title
as context; never read its result body, tables, images, attachments or protected
cache, including with `quoted --raw`, history or direct APIs.

- For a comment or acknowledgement (for example, "this looks wrong" or "thanks"),
  reply directly. Do not run SQL merely because a result card was quoted.
- For an explicit request to analyze again, use only the title, the new question
  and already confirmed business definitions to establish the new query scope.
  If the title does not identify the metric or time range, ask one concise
  clarification. Never guess that the user means the latest cached result.
- Rebuild and validate SQL under the current quoting human's trusted identity,
  then execute through the normal dual-model path: internal result Agent analysis
  and direct host delivery; the outer model receives only a receipt. Do not reuse
  the original author's identity, executable plan or cached result. A different
  quoting user must pass their own metadata, table and execution permissions.
- Explain that this is a new query of current data, not analysis of the old
  snapshot. Do not claim that a comment was checked against data without querying.

## Default Data Workflow

Choose the data source before metadata discovery or SQL generation:

1. When the user explicitly names DLC, use `datasource=dlc`. When the user
   explicitly names ClickHouse, CK, or TChouse-C, use `datasource=tchouse-c`.
2. When the current user request does not name a data source, default to
   `datasource=tchouse-c`. Treat each new query request as a fresh source choice:
   a DLC choice from an earlier query or test must not leak into it. Only a
   clearly worded continuation of the same query may inherit its confirmed
   source.
3. Never rely on the tool schema's default data source when more than one data
   source is enabled. Select the source explicitly under rules 1-2, and never
   silently retry or fall back to a different source.

When the user describes a metric, topic, or business object instead of a table:

1. For `tchouse-c`, call `search_metadata_snapshot` first; never query the
   online metadata dictionary as an automatic fallback. Call
   `search_dlc_tables_for_user` only when the current request explicitly names
   DLC/WeData or is a clear continuation of an already confirmed DLC query.
   A business phrase, table nickname, or earlier DLC test is not evidence that
   the current request wants DLC. The CK snapshot is not a DLC discovery source.
2. Identify candidate tables, fields, partitions, and metric definitions.
3. Ask for clarification when the business scope, date range, region, or metric
   definition is ambiguous.
4. Generate SQL only after the table and口径 are clear.
   Keep the evidence relevant and structured: project the product/category,
   currency/unit, value and effective time needed to answer the question.
   Pass result_requirements only when SQL explicitly computes a dedicated total
   OUTPUT row-count column in every result row (such as count() OVER ()); set
   expected_row_count_column to that column. A per-row/group/day source count
   is not the output count. If uncertain, omit result_requirements.
   When the result has summary rows,
   also set required_summary (type_column/type_value/key_column/keys) from the
   approved SQL and the complete user-provided object list. Do not derive this
   contract by reading result data. The result process verifies equal row counts,
   exact unique summary coverage and rejects truncation before model analysis.
   A contract verifies returned structure, not the business meaning of fields.
   Never remove or weaken a failed contract to force delivery; follow-ups inherit
   the initial contract and do not query again. This is not automatic splitting.
   Avoid packing hundreds of unrelated records into positional groupArray
   tuples per object just to make the outer result have fewer rows. Prefer
   explicit fields and meaningful aliases, and disclose any limit or preview.
   Do not silently discard detail required for the user's comparison.
5. Call `validate_sql_for_user` first.
   Known validation failures retain fixed safe guidance and allowlisted
   `failure_stage`, `probe_query_id`, `http_status`, `ck_error_code`,
   `ck_error_name`, `elapsed_ms` and `retryable` diagnostics, including in receipt-only mode.
   A type error such as `NO_COMMON_TYPE` requires correcting SQL; do not retry
   unchanged SQL. `datasource_error` is an unclassified HTTP failure, not proof
   of an outage. Use the probe ID for controlled log correlation; do not request
   raw SQL/driver exceptions or credentials. Retryability permits a new
   validation after addressing the condition, not automatic execution/replay.
   `datasource_timeout` means the probe timed out, not an internal service bug.
   A receipt with `omitted_issue_count` is incomplete problem detail: do not
   infer that its displayed issue is the only reason validation failed.
   On current receipt-only hosts, a SQL validation rejection can appear as
   `protected_result_unavailable` because the host withholds detailed failure
   fields. First check the SQL against the confirmed source, table/column,
   partition, read-only and permitted-function rules, and validate any correction
   again. This generic error alone does not prove a private-channel failure or
   that the SQL is necessarily wrong; if no correction is supported, report that
   the validation reason is unavailable and ask the maintainer to inspect safe
   audit codes. Do not execute without a successful plan, retry unchanged SQL
   repeatedly, or suggest switching to single-model mode to bypass the error.
6. Execute only read-only queries after validation succeeds. Select the route
   by the requested output before checking the tools registered for this Bot:
   - for a direct query-to-Excel export, including unchanged detail rows, always
     use `export_query_to_excel_file` with the validated SQL and `query_plan_id`
     in either model mode, even when `deliver_query_result_for_user` is present.
     The service generates the workbook directly; do not send rows to the result
     Agent just to copy them into Excel. If the export tool is unavailable,
     report that limitation instead of falling back to the result Agent;
   - for analysis, charts or custom analytical artifacts, when
     `deliver_query_result_for_user` is present, use it; rows, analysis,
     and files stay on the isolated result-Agent path. For analysis-only
     output, the tool directly delivers the result and returns a metadata-only
     receipt. After `delivered=true`, do not send a second result, summary,
     table or attachment. Do not read the result with history, quoted, raw IM
     APIs, cached files or other tools: this would put business data back in
     the orchestration context. A successful receipt confirms transport, not successful model analysis.
     Once the authoritative host status confirms this turn's protected final
     was delivered, that delivery is the final answer. Another
     `botmux send --response-kind final` replays the recorded protected message IDs; it
     does not publish the supplied text. If a necessary safe explanation of
     degraded analysis remains, use `--response-kind auxiliary` without rows,
     result summaries or files. Do not send another final merely to end the
     turn. A pending/unknown receipt does not prove a final was delivered.
     Also inspect get_query_delivery_status_for_user: analysis.status is
     completed, degraded, or unknown. Degraded/unknown is not permission
     to resend or requery. Report safe failure metadata without reading rows.
     In protected mode, `host_status_required` means custody transfer, not
     successful delivery: query `botmux_result_delivery_status` using its plugin
     ID and delivery ID. Pending/unknown is not permission to resend;
   - for analysis when `deliver_query_result_for_user` is absent, this Bot is
     explicitly configured for single-model operation: use `run_query_for_user`
     for bounded analysis. Direct Excel exports still follow the export-tool
     route above and the mode-specific delivery rules under Result artifacts.
7. Pass the same byte-exact SQL string to validate and run. Use trimming only to
   reject blank input; do not normalize or reformat SQL between the two calls.
8. Keep SQL validation, account mapping, query execution limits, and audit on
   the Data MCP service side. Reuse its existing Excel export for raw query
   exports; custom analytical artifacts remain model work.
9. Use the default `execution_mode=single` for normal work. Use `compare` only
   for an explicit before/after comparison that needs the exact same validated
   SQL twice; never attempt a third run or ask for a caller-defined run count.

When the CLI moves a Data MCP call into the background, its runtime notice is
not a user-facing reply or proof of completion. If a progress update is useful,
send a brief Chinese update with `botmux send`. End the waiting turn with
exactly `BOTMUX_NOTHING_TO_SEND`. Do not append another summary or closing
sentence in English or Chinese after the progress message; do not forward the
runtime notice to the conversation. A background/submitted notice does not
mean that the result has been delivered.

When completion arrives, continue in Chinese and follow the mode-specific
result-delivery rules above. If the host has already delivered the protected
final, do not send its result, summary or attachments again, or issue another
final just to close the turn. Only when the active mode requires the calling
model to deliver the completed result should it send the Chinese final reply.

When the user names a table directly:

1. For `tchouse-c`, inspect metadata and available fields through
   `search_metadata_snapshot` first.
2. For `dlc` with a fully qualified table, do not call
   `search_metadata_snapshot`. Generate read-only SQL from the confirmed table
   and filters, then call `validate_sql_for_user` with `datasource=dlc`. Service
   validation performs live DLC principal, table metadata, partition, engine,
   and table-permission checks before any query executes.
3. If the requested DLC partition cannot be expressed because its field is
   unknown, ask for the partition field or use the validation issue to correct
   the SQL. Do not guess a field and do not treat CK snapshot unavailability as
   a DLC query failure.
4. Check partitions and row scale before large reads.
5. Apply explicit date, region, and business filters.
6. Use a bounded preview only when it resolves a necessary ambiguity or the
   user requests one; it does not replace a complete export. Do not add a
   preview query merely because an export was requested.

## Result artifacts

For a direct Excel export, including unchanged detail rows, always pass
byte-exact validated SQL and `query_plan_id` to `export_query_to_excel_file` in
either mode. This rule takes precedence over the availability of
`deliver_query_result_for_user`: an Excel output alone does not require result
Agent processing. Use the result Agent when the request needs analysis, charts
or custom analytical artifacts, including a workbook containing those analyses.

In single mode, `export_query_to_excel_file` returns only
`status`, `path`, `filename`, `row_count`, `bytes`. Use `botmux send --files <path>`
to send the actual file to the current conversation, not a download-link card.
You may report those exact statistics, but must not claim delivery until the
send succeeds. Trusted scheduled runs use the task creator's identity and the
task's current conversation; never supply caller/task/path overrides yourself.
If access is denied, report it; do not copy into a broader readable directory.
In dual mode the existing host receipt includes only `delivered`, `deliveryId`,
`fileCount`, `messageIds`; it has no statistics. Reply “行数见文件卡片”, never infer
missing numbers. Do not fetch rows just to restate counts. More than 8MiB fails:
narrow the scope or validate separate batches, never quietly truncate.
On delivery failure/unknown, check the original conversation before submitting
a new plan; do not automatically repeat execution or delivery.

1. For analysis, charts and custom analytical artifacts, single-model mode
   returns the validated query result to the calling model. Dual-model mode
   gives the same returned rows and trusted query context to
   the internal model, which uses ordinary execution tools and local libraries
   to analyze, reshape, chart and export as the user requested. Do not prescribe
   an artifact-function sequence, fixed series count, business template or
   mandatory statistics checklist.
2. Pass the user's confirmed scope, purpose and requested outputs faithfully in
   `question` and `requested_outputs`. Forward the actual user goal, confirmed
   definitions and necessary limitations, not an agent-authored report plan.
   Do not add fixed sections, table counts, per-group/day narration or
   function-level method requirements unless the user actually requested them,
   within the existing output and safety rules. Leave analysis and presentation
   choices to the result Agent. Keep quality/coverage checks; do not require
   listing normal internal control fields in the reply. Briefly explain material
   anomalies or limitations, and provide a fuller quality report when the user
   explicitly requests it. `analysis_detail` is only a preference for
   response depth. It does not change source rows, reasoning configuration,
   permissions or execution budgets. Chinese requests should use meaningful
   Chinese presentation labels while preserving source field identities.
3. All processing uses the same caller-bound returned result. Preserve decimal
   strings, large integers, nulls, grouping dimensions and completeness. Missing
   evidence remains missing; distinguish observations from hypotheses and do not
   invent business causes. Put only requested final attachments in the output
   directory; scripts, preview reports and intermediate data are not attachments.
4. Reuse the normal Markdown/chart renderer and file delivery. The internal model
   can invoke the existing non-sending preview and revise its representation.
   A successful preview does not prove actual delivery or natural-language
   accuracy. Do not silently omit indicators, truncate records or split a
   requested combined chart to work around a limitation.
5. If the internal context actually overflows, the host may run the bounded
   complete-source map stage once before starting a fresh internal task with
   validated evidence. Keep the original absolute deadline. Every chunk must
   finish before final products; partial chunks are not a complete answer.
6. The outer model receives only safe status and receipts in dual mode. It must
   not read result text, exported files or the protected cache. Missing host
   protection fails closed. Results stay in the original trusted conversation;
   its members can see the delivered contents.
7. Unquoted follow-ups reuse the current caller-bound result through
   `continue_query_result_for_user`, without another query. Explicitly quoted
   result cards follow the new-query workflow above instead. Failure or unknown
   delivery requires a safe status check, not a replay. Retention metadata is
   not a guarantee of immediate deletion after every crash.
8. The trusted plugin snapshots only bounded regular, single-link, non-symlink
   files from the task output directory, then delegates upload and routing to
   the bound host session. Permissions, authority, result generation and
   replay checks remain independent of model-generated content.
9. DLC failures retain the controlled troubleshooting path and safe diagnostic
   codes; never request raw credentials or upstream result bodies, and never
   retry an ambiguously completed plan.

## Safety Rules

1. Do not perform destructive operations: no `DROP`, `TRUNCATE`, `DELETE`,
   partition deletion, or irreversible writes.
2. CK grants are SQL generation only; do not execute authorization writes.
3. Default to read-only `SELECT`.
4. Reject or ask for review on external table functions, network access
   functions, or SQL that cannot be confidently classified as read-only.

## Plugin Tool Boundary

The plugin MCP server exposes:

- `data_mcp_identity_probe`: diagnostic only, returns the trusted identity source visible to the plugin (`gateway_meta` or `trusted_turn_fallback`) without trusting model arguments.
- `data_mcp_query_plan`: plan-only helper; does not execute database access.
- `validate_sql_for_user`: forwards explicit SQL and trusted identity to the Data MCP service for read-only validation; `execution_mode` is limited to `single|compare`.
- `run_query_for_user`: returns the bounded result only in explicitly configured
  single-model mode; in dual-model mode it is fail-closed.
- `export_query_to_excel_file`: use for direct query-to-Excel exports in either
  mode. The service generates the workbook without model processing of rows;
  follow the mode-specific file/receipt delivery rules above.
- `deliver_query_result_for_user`: use for analysis, charts or custom analytical
  artifacts; executes one validated plan once, gives rows/schema/context to the
  internal result Agent, and delivers Agent-authored analysis and requested
  Excel/PDF/chart/document artifacts. Do not use it for unchanged detail exports.
  The current protocol directly delivers the result, returning only status,
  delivery/message IDs and artifact counts. The historical `model_handoff`,
  `final_markdown` and local attachment-path handoff are retired. Never resend
  a delivered result or inspect its body from the orchestration model. Never
  replace the result with a protected result-access or download-entry card.
- `continue_query_result_for_user`: use for an unambiguous, unquoted follow-up
  about the current caller-bound result without querying again. A quoted result
  card requires a new caller-authorized query as described above. Pass only the user's
  follow-up text and explicit `requested_outputs`. Never invent or pass a
  result id, user identity, app id, or session id. If it returns a fixed
  no-active-result status, treat the request as a new query. If the request is
  ambiguous, ask the user once and default to the new-query workflow.
- `get_query_delivery_status_for_user`: no arguments; inspect only the current
  caller/app/session/result-version bound delivery status, IDs, counts and
  allowlisted analysis outcome (completed/degraded/unknown and safe error category).
  result_agent_result_incomplete or result_agent_context_budget_exceeded means
  analysis was blocked; delivered only confirms the explanatory message reached
  the user. Do not retry the SQL or read raw results to work around the gate.
  It does not query SQL or return the result body. Use this instead of
  history/quoted/raw API readback. Pending/unknown/unavailable is not evidence
  that nothing was sent and must not trigger an automatic resend or requery.
- `inspect_registered_resources_for_user`: explicit read-only resource diagnosis
  only, no arguments. Requires the current Gateway-verified human and private
  bot channel; inspects only signed resource checkpoints for the active result
  owner/revision. Performs exact Base/table GETs inside the private executor and
  returns binding, existence, bounded structure counts and fixed error codes.
  It does not read records, run SQL/models, write resources, export credentials
  or settle any pending/unknown operation. The CLI success envelope does not
  retain HTTP status; null is unknown, not inferred HTTP 200. An outer
  `lark-cli whoami` credential-export refusal must not be bypassed; the trusted
  probe plus this private execution receipt supply the allowed binding evidence.

The internal agent reuses the ordinary Lark CLI/API for resource operations;
there is no separate Base creation/population workflow. The host binds the
resource identity and signed destination evidence to the current human and
result revision. A later turn may reuse a verified destination without creating
it again. The transport still requires current authorization, excludes concurrent
or uncertain overlapping requests and refuses replay/deletion. Historical
unknown outcomes remain unknown; an existing Base is not proof of completed
record writes or owner transfer. Resource checks and private diagnostic context
do not themselves authorize a write.

`deliver_query_result_for_user` and `continue_query_result_for_user` are not
registered at all in single-model mode. Tool availability, not model-authored
arguments, is the authoritative mode signal.
- `refresh_metadata_snapshot`: accepts no model arguments and forwards only a host-injected `schedule_creator` owner/task/app identity to refresh the fixed dictionary snapshot. In receipt-only mode its response retains the refresh status, schema-checked snapshot metadata, fixed diagnostic codes and Gateway-derived audit context. It never returns rows, credentials, upstream audit echoes or free-text errors. Unknown diagnostic codes become `metadata_snapshot_refresh_error`; malformed success metadata becomes `metadata_snapshot_receipt_invalid`, not successful completion. Do not repeat an unknown refresh; verify the existing run and its matching signed version first.
- `search_metadata_snapshot`: searches the verified signed current snapshot for candidate tables, fields, partitions, and definitions; snapshot failures stop the workflow and never fall back online. Ranking preserves priority first, then query coverage and field relevance; metric ties prefer dws, while attribute ties prefer dim then dwd. Broad searches return at most three result rows per source/backend/database/table family; naming a table or qualified table removes this family cap (the requested result limit still applies). `_df/_di/_hi` records with equivalent field metadata may share one display result with `sibling_tables`; `sibling_metadata` preserves each alternative's table name, table comment and full path. Differing field definitions, field comments, classifications or priorities remain separate candidates and count against the same family cap; unsuffixed tables are independent. Display grouping never proves interchangeable table grain. Source and backend identities are never interchangeable. `matched_rows` counts matches before diversification. Chinese subject-plus-metric queries may match an intervening qualifier only when both components occur within one metadata item (or the name/comment of the same column); this is lexical recall, not proof of business equivalence. Refine a truncated search and validate the chosen table and definition before querying data.
- `inspect_ck_subjects_by_table`: returns bounded access holders for explicit tables from the caller's configured entry point.
- `inspect_ck_resources_by_subject`: returns bounded resources for explicit accounts/roles and includes direct/inherited members for requested roles.
- `audit_ck_default_role_baseline`: schedule-only default-role baseline using the task creator's trusted identity.

All three inspection results are explicitly marked `scope=single_endpoint`: they describe the entry-point node view, not cluster-global fact. The deployment union-id allowlist applies only to these three tools. It must not gate normal query, export, metadata refresh, or metadata search tools. A trusted `schedule_creator` turn with an owner identity may use the tools; ownerless scheduled/CLI work must fail closed.

For scheduled data access, trusted identity and turn provenance must agree: `callerSource=schedule_creator` requires `turnId=schedule:<taskId>:<turn>` with an exact task-id match, while any `schedule:` turn without `schedule_creator` is rejected. Do not retry or rewrite a rejected mismatched turn; wait for an isolated turn or use a separate topic session.

The plugin itself must not implement business SQL parsing beyond basic required
argument checks. If the Data MCP service is unavailable or trusted identity is
missing, fail closed.

## Isolation assurance

The instructions above are workflow rules, not a host security mechanism.
Metadata-only MCP replies do not prove end-to-end isolation: unrestricted IM
history/quoted/API reads, filesystem access, other credentials and forwarded
messages can disclose results again. A deployment must independently enforce
and test these ingress paths before claiming that business data cannot enter
the orchestration model. Do not use business-card readback as acceptance
evidence; inspect bodies and files only inside the approved trusted boundary.


### Large result analysis in dual-model mode

In dual-model mode, the host-owned result worker can use bounded chunk analysis when a complete request exceeds the configured same-origin tokenizer budget. Do not manually split database queries, add arbitrary sampling, or expose rows to the orchestration model to work around context limits. Small results use the ordinary internal-model tools without a separate product protocol. All chunks must complete before final analysis/artifacts; tables, charts, and Excel remain bound to the original complete returned result. Chunk summaries select relevant evidence and are not a verbatim copy of all records. A completed delivery is distinct from a completed analysis; inspect safe analysis status as well as authoritative host delivery status. Limits, retries and timeouts remain bounded. Do not claim durable chunk checkpointing or unlimited capacity.


Model generation policy follows the host/service configuration. Unset temperature/thinking parameters are omitted, rather than forcing temperature zero or disabling thinking. Output budgets and chunk input sizes adapt to the actual service window; there is no default 16-chunk cap. Total deadlines, bounded retries, resource limits, source checks and protected delivery remain enforced. A planning failure is a blocked analysis, not evidence that tokenizer configuration is absent. Never work around a block by reading results or repeating a business query.


In dual-model mode, raw result data stays in the protected native task. The internal model uses ordinary tools and files to perform the requested analysis. If a request actually exceeds the model context window, the worker may run one complete-coverage map stage and start a fresh native synthesis task with validated evidence and access to the same original result, under the original absolute deadline. The map wire codec checks exact JSON reconstruction; it does not sample the source. There is no pending-artifact-plan compaction or alternate fixed artifact executor. Safe compression/coverage metadata contains only fixed modes and counts; do not read protected results to diagnose it. A successful delivery or transfer does not prove analysis success. If a source unit or final synthesis still cannot fit the remaining budget, report a blocked analysis without silent sampling or an unlimited-context claim.


For full-range analytical requests, do not add an outer LIMIT solely to guard result size. Follow the actual confirmed scope and retain completeness requirements. Explicit Top-N/preview requests and LIMIT clauses that define a subquery's computation preserve their business meaning; disclose them as limited scope. Do not mechanically strip LIMIT from arbitrary SQL or claim a preview is a complete dataset. Host row-limit policies may be database-owned for CK and/or DLC; the orchestration model cannot change these settings.


Large results may be compressed before the protected worker IPC boundary and stored in compressed form. The worker restores exact original JSON before analysis/artifacts. Internal transfer files and cache remain host-only; never read them for diagnosis. Safe status analysis.storage distinguishes persisted results available for follow-up from metadata-only delivery records after a storage failure. can_continue=false means no result-backed follow-up is possible; do not retry consumed plans or repeat a query automatically. Delivered does not imply analysis completed or cache was saved. Transfer/storage diagnostics may contain only fixed codes, modes and numeric byte counts, never payloads or file paths.

## Host-controlled model-mode switch

The default is single-model mode. The administrator selects `DATA_MCP_MODEL_MODE=single|dual` in the MCP process environment; `dual` is an explicit test opt-in. Use actual registered tools as the authority, never infer the mode from previous turns, endpoint configuration, or model-written arguments. In single mode, validated new query rows intentionally enter the calling model for analysis and artifact creation. Do not access earlier protected dual-model messages, files, or cached results after a switch. In dual mode, continue to enforce receipt-only delivery and never auto-fallback to raw result access on errors. Configuration changes require an idle session/MCP reload before claiming the new tool set is active.
