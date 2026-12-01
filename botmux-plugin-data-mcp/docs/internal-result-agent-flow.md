# Internal result Agent flow

The single- and dual-model paths share trusted caller identity, Data MCP
validation and the existing general-purpose tools. They differ in which model
receives and processes the query result.

1. The calling Agent confirms metrics, time range, filters, grouping, units and
   timezone, then generates SQL. The calling CLI is not restricted to Codex.
2. Data MCP validates permissions and read-only policy and executes the approved
   plan. Result context and schema stay bound to that plan. ClickHouse JSON
   transport quotes Decimal and 64-bit integers; the Python service also preserves
   unquoted float tokens defensively, avoiding early numeric rounding.
3. In single mode the calling model receives the bounded validated result and
   uses its own ordinary tools to analyze it and produce the requested outputs.
4. In dual mode raw execution is refused. The MCP server passes the protected
   result, schema, quality manifest and canonical context over bounded stdio IPC
   to a separate private-network result Agent with an allowlisted environment.
5. The internal Agent uses ordinary execution tools and available local libraries
   for calculations, prose, charts and files. It chooses the presentation and
   checks its work against the same source result, preserving exact values and
   nulls. There are no dedicated `create_chart`/`create_excel` business functions,
   fixed metric counts or controlled prose templates.
6. Interactive charts reuse the existing Markdown Vega-Lite subset and host
   VChart conversion. Static images and documents use ordinary file generation.
   The accepted presentation conventions are recorded in
   [the baseline](../../docs/accepted-dual-model-baseline-20261201.md); the host
   checks safety, protocol, capacity and delivery, not business correctness.
7. Explicit Lark resource work uses the ordinary private tool channel with the
   host-bound resource identity: bot or user as configured. This is separate
   from the trusted human query identity. Models cannot change it or substitute
   personal OAuth for missing bot application permissions. Resource binding,
   signed ACKs, unknown-effect replay guards and deletion restrictions apply.
8. The protected host verifies caller/session/app and staged resource bindings,
   consumes the private delivery envelope, and sends the Agent-authored response
   and artifacts to the original conversation. The calling model receives only
   a safe receipt, without protected rows, prose, paths or file bytes.

`continue_query_result_for_user` reuses the caller-bound stored result without
rerunning SQL. Requested output types describe genuinely requested artifact
categories, not dedicated tool calls or business capabilities. Each output
category can be reserved once per trusted turn. An overlapping reservation
rejects the whole attempt before processing, with the compatible `rate_limited`
code, `reason=followup_output_already_reserved` and `task_accepted=false`.
This is not a timed cooldown or evidence about an earlier task's completion.
Check safe status; do not automatically retry, forge identity/turn, clear locks,
or relabel outputs to bypass the guard.

Neither mode uses a Data MCP final-file export endpoint. Delivery success,
model completion and content acceptance are distinct: a receipt or a tool count
alone does not prove numeric correctness, visual clarity or client interaction.
