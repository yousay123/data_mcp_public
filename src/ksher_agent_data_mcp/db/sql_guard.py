import re
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from time import monotonic
from urllib.error import HTTPError, URLError
from uuid import uuid4

import sqlglot
from sqlglot import exp

from ksher_agent_data_mcp.config import Settings
from ksher_agent_data_mcp.db.query_executor import (
    execute_clickhouse_json,
    parse_clickhouse_jdbc_url,
)
from ksher_agent_data_mcp.db.validation_message import mask_validation_message
from ksher_agent_data_mcp.metadata.catalog import (
    MetadataAccessDenied,
    MetadataCatalog,
    MetadataLookupError,
    TChouseCMetadataCatalog,
)
from ksher_agent_data_mcp.models.contracts import (
    CredentialRef,
    DlcPrincipalRef,
    ResolvedPrincipal,
    SqlValidationResult,
    Status,
    TableMeta,
    UserContext,
    ValidationIssue,
)

CLICKHOUSE_PERMISSION_ERROR_NAMES = frozenset(
    {
        "ACCESS_DENIED",
        "AUTHENTICATION_FAILED",
        "IP_ADDRESS_NOT_ALLOWED",
        "UNKNOWN_USER",
    }
)

CLICKHOUSE_SQL_ERROR_NAMES = frozenset(
    {
        "AMBIGUOUS_COLUMN_NAME",
        "BAD_ARGUMENTS",
        "CANNOT_PARSE_DATE",
        "CANNOT_PARSE_DATETIME",
        "CANNOT_PARSE_TEXT",
        "DUPLICATE_COLUMN",
        "ILLEGAL_AGGREGATION",
        "ILLEGAL_COLUMN",
        "ILLEGAL_TYPE_OF_ARGUMENT",
        "INVALID_JOIN_ON_EXPRESSION",
        "MISSING_COLUMNS",
        "MULTIPLE_EXPRESSIONS_FOR_ALIAS",
        "NOT_AN_AGGREGATE",
        "NO_COMMON_TYPE",
        "NO_SUCH_COLUMN_IN_TABLE",
        "NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
        "SYNTAX_ERROR",
        "TYPE_MISMATCH",
        "UNKNOWN_AGGREGATE_FUNCTION",
        "UNKNOWN_DATABASE",
        "UNKNOWN_FORMAT",
        "UNKNOWN_FUNCTION",
        "UNKNOWN_IDENTIFIER",
        "UNKNOWN_STORAGE",
        "UNKNOWN_TABLE",
        "UNKNOWN_TYPE",
        "UNSUPPORTED_JOIN_KEYS",
        "UNSUPPORTED_METHOD",
    }
)

# Only the terminal engine trailer is metadata. Earlier lines and parentheses
# may be values emitted by SQL; never promote them into structural fields.
CLICKHOUSE_ERROR_NAME_PATTERN = re.compile(
    r"\(([A-Z][A-Z0-9_]{0,63})\)[ \t]+\(version[ \t]+"
    r"[0-9]+(?:\.[0-9A-Za-z_-]+){1,6}"
    r"(?:[ \t]+\([A-Za-z0-9 ._-]{1,64}\))?\)[ \t\r\n]*\Z"
)
CLICKHOUSE_RESOURCE_ERROR_NAMES = frozenset(
    {
        "MEMORY_LIMIT_EXCEEDED", "TOO_MANY_SIMULTANEOUS_QUERIES",
        "TIMEOUT_EXCEEDED", "TOO_SLOW", "QUOTA_EXCEEDED", "TOO_MANY_ROWS_OR_BYTES",
    }
)
CLICKHOUSE_ERROR_CODE_PATTERN = re.compile(r"^TChouse-C HTTP \d{3}: Code:\s*([+-]?\d{1,16})\.")

BLOCKED_READONLY_EXPRESSIONS = (
    exp.Delete,
    exp.Drop,
    exp.Insert,
    exp.Update,
    exp.Create,
    exp.Alter,
)

SYSTEM_USERS_ALLOWED_COLUMNS = frozenset(
    {"name", "default_roles_all", "default_roles_list", "default_roles_except"}
)

RESTRICTED_ACCESS_SYSTEM_TABLES = frozenset(
    {
        "system.current_roles",
        "system.enabled_roles",
        "system.grants",
        "system.quota_limits",
        "system.quotas",
        "system.quota_usage",
        "system.role_grants",
        "system.roles",
        "system.row_policies",
        "system.row_policy_usage",
        "system.settings_profile_elements",
        "system.settings_profiles",
        "system.users_directories",
    }
)

ALLOWED_SHOW_PREFIX = re.compile(
    r"^(?:DATABASES|TABLES|COLUMNS|FUNCTIONS|CREATE\s+(?:TABLE|VIEW))\b",
    re.IGNORECASE,
)

SHOW_SETTINGS_CLAUSE = re.compile(
    r'''\bSETTINGS\b\s+(?:[A-Za-z_][A-Za-z0-9_]*|`(?:``|[^`])+`|"(?:""|[^"])+")\s*=''',
    re.IGNORECASE,
)


@dataclass(frozen=True)
class SqlGuard:
    settings: Settings
    catalog: MetadataCatalog
    datasource: str = "tchouse-c"
    dialect: str = "clickhouse"

    def validate(
        self,
        user: UserContext,
        sql: str,
        datasource: str = "tchouse-c",
        credential: ResolvedPrincipal | None = None,
        max_rows: int | None = None,
        max_rows_ceiling: int | None = None,
        default_rows: int | None = None,
    ) -> SqlValidationResult:
        issues: list[ValidationIssue] = []
        service_ceiling = max_rows_ceiling or self.settings.max_rows
        effective_max_rows = (
            min(max_rows, service_ceiling) if max_rows and service_ceiling
            else max_rows or service_ceiling
        )
        datasource = datasource.lower()
        if datasource != self.datasource:
            issues.append(
                ValidationIssue(
                    code="unsupported_datasource",
                    severity="error",
                    message=f"当前适配器仅支持 {self.datasource} SELECT / SHOW 查询：{datasource}",
                )
            )
            return self._finish(datasource, None, [], [], issues)

        if len(sql.encode("utf-8")) > self.settings.max_sql_bytes:
            issues.append(
                ValidationIssue(
                    code="sql_too_large",
                    severity="error",
                    message="SQL 文本超过服务允许的最大长度",
                )
            )
            return self._finish(datasource, None, [], [], issues)

        try:
            expressions = sqlglot.parse(sql, read=self.dialect)
        except Exception as exc:
            issues.append(
                ValidationIssue(
                    code="parse_error",
                    severity="error",
                    message=f"SQL 解析失败：{exc}",
                )
            )
            return self._finish(datasource, None, [], [], issues)

        if len(expressions) != 1:
            issues.append(
                ValidationIssue(
                    code="multiple_statements",
                    severity="error",
                    message="一次只允许提交一条 SQL",
                )
            )
            return self._finish(datasource, None, [], [], issues)

        expression = expressions[0]
        if _has_query_settings_clause(expression, sql):
            issues.append(
                ValidationIssue(
                    code="query_settings_not_allowed",
                    severity="error",
                    message="SQL 不允许包含 SETTINGS 子句；查询设置由服务与数据引擎统一管理",
                )
            )
            return self._finish(datasource, None, [], [], issues)

        if self._is_show_command(expression):
            if not _is_allowed_show_command(expression):
                issues.append(
                    ValidationIssue(
                        code="restricted_access_metadata",
                        severity="error",
                        message=(
                            "通用查询接口仅开放库表结构类 SHOW；"
                            "账号、角色、授权、策略和配额元数据请使用受限权限审计工具"
                        ),
                    )
                )
            return self._finish(datasource, self._normalize_sql(expression), [], [], issues)

        if not isinstance(expression, exp.Select) and not expression.find(exp.Select):
            issues.append(
                ValidationIssue(
                    code="not_select",
                    severity="error",
                    message="只允许执行只读 SELECT 或 SHOW 查询",
                )
            )

        for blocked in BLOCKED_READONLY_EXPRESSIONS:
            if expression.find(blocked):
                issues.append(
                    ValidationIssue(
                        code="dangerous_statement",
                        severity="error",
                        message=f"禁止执行危险 SQL 类型：{blocked.__name__}",
                    )
                )

        if any(issue.severity == "error" for issue in issues):
            return self._finish(datasource, None, [], [], issues)

        columns = sorted({column.name for column in expression.find_all(exp.Column) if column.name})
        tables, table_function_issues = _query_tables(expression)
        issues.extend(table_function_issues)
        if isinstance(credential, DlcPrincipalRef):
            for table in expression.find_all(exp.Table):
                catalog = table.catalog
                if catalog and catalog.lower() != credential.catalog.lower():
                    issues.append(
                        ValidationIssue(
                            code="dlc_catalog_mismatch",
                            severity="error",
                            message=f"DLC 查询不允许跨到未配置的数据目录：{catalog}",
                            suggested_action=f"仅使用已配置目录 {credential.catalog}",
                        )
                    )
        restricted_access_tables = sorted(set(tables) & RESTRICTED_ACCESS_SYSTEM_TABLES)
        if restricted_access_tables:
            issues.append(
                ValidationIssue(
                    code="restricted_access_metadata",
                    severity="error",
                    message=(
                        "通用查询接口不开放账号、角色、授权、策略或配额系统表；"
                        "请使用受限权限审计工具"
                    ),
                )
            )
        if "system.users" in tables:
            restricted_columns = sorted(set(columns) - SYSTEM_USERS_ALLOWED_COLUMNS)
            unsafe_projection = _has_unsafe_system_users_projection(expression)
            if unsafe_projection or restricted_columns:
                issues.append(
                    ValidationIssue(
                        code="restricted_system_columns",
                        severity="error",
                        message=(
                            "system.users 仅允许查询 name、default_roles_all、"
                            "default_roles_list、default_roles_except；禁止 SELECT * 或认证/来源限制元数据"
                        ),
                        suggested_action="权限一致性核验请改用固定模板审计工具",
                    )
                )
        if any(issue.severity == "error" for issue in issues):
            return self._finish(datasource, None, tables, columns, issues)

        if self._should_probe_query_access(credential):
            query_access_issues = self._probe_query_access(expression, credential, sql)
            if query_access_issues:
                return self._finish(datasource, None, tables, columns, query_access_issues)
            table_metas = {table: _minimal_table_meta(table) for table in tables}
            failed_tables: set[str] = set()
            table_issues = []
        else:
            table_metas, failed_tables, table_issues = self._describe_tables(tables, credential)
        issues.extend(table_issues)
        missing_tables = [
            table for table in tables if table not in table_metas and table not in failed_tables
        ]
        for table in missing_tables:
            candidates = _candidate_tables(self.catalog, table, credential)
            suggested_action = (
                "请向用户确认要查询的表和业务口径后再执行；候选表：" + "、".join(candidates)
                if candidates
                else "请让智能体先查询元数据字典确认表名；如果候选表不唯一，请向用户追问表和口径"
            )
            issues.append(
                ValidationIssue(
                    code="unknown_table",
                    severity="error",
                    message=f"元数据字典中找不到表：{table}",
                    suggested_action=suggested_action,
                )
            )

        if self.settings.require_partition_filter:
            issues.extend(self._partition_issues(expression, datasource, tables, table_metas))

        if max_rows or max_rows_ceiling:
            effective_default_rows = min(
                default_rows or self.settings.default_limit, effective_max_rows
            )
            normalized_sql, limit_was_injected, limit_was_capped, effective_limit = self._bounded_sql(
                expression, effective_max_rows, effective_default_rows
            )
        else:
            normalized_sql = self._normalize_sql(expression)
            limit_was_injected = limit_was_capped = False
            root_limit = expression.args.get("limit")
            limit_expression = root_limit.args.get("expression") if root_limit else None
            effective_limit = (
                int(limit_expression.this)
                if isinstance(limit_expression, exp.Literal)
                and not limit_expression.is_string and str(limit_expression.this).isdigit()
                else None
            )
        if limit_was_injected:
            issues.append(
                ValidationIssue(
                    code="limit_injected",
                    severity="warning",
                    message=(
                        "SQL 未显式限制返回行数，服务将追加 LIMIT "
                        f"{effective_default_rows}"
                    ),
                )
            )
        elif limit_was_capped:
            issues.append(
                ValidationIssue(
                    code="limit_capped",
                    severity="warning",
                    message=f"SQL 返回行数上限已收敛为 LIMIT {effective_max_rows}",
                )
            )

        return self._finish(
            datasource,
            normalized_sql,
            tables,
            columns,
            issues,
            effective_limit=effective_limit,
        )

    def _describe_tables(
        self,
        tables: list[str],
        credential: ResolvedPrincipal | None,
    ) -> tuple[dict[str, TableMeta], set[str], list[ValidationIssue]]:
        if not tables:
            return {}, set(), []

        max_workers = min(len(tables), 8)
        with ThreadPoolExecutor(max_workers=max_workers) as executor:
            futures = {
                table: executor.submit(self.catalog.describe_table, table, credential)
                for table in tables
            }

            table_metas: dict[str, TableMeta] = {}
            failed_tables: set[str] = set()
            issues: list[ValidationIssue] = []
            for table in tables:
                try:
                    table_meta = futures[table].result()
                except MetadataAccessDenied:
                    failed_tables.add(table)
                    account = _principal_label(credential)
                    issues.append(
                        ValidationIssue(
                            code="permission_denied",
                            severity="error",
                            message=f"数据库账号 {account} 没有访问表 {table} 的权限",
                            suggested_action=f"请确认当前提问人的 {self.datasource} 身份已被授权该表 SELECT 权限",
                        )
                    )
                    continue
                except MetadataLookupError:
                    failed_tables.add(table)
                    issues.append(
                        ValidationIssue(
                            code="metadata_lookup_error",
                            severity="error",
                            message=f"无法完成表目录预检：{table}",
                            suggested_action=f"请稍后重试；若持续失败，请联系维护方检查 {self.datasource} 元数据探测链路",
                        )
                    )
                    continue

                if table_meta is not None:
                    table_metas[table] = table_meta

        return table_metas, failed_tables, issues

    def _should_probe_query_access(self, credential: ResolvedPrincipal | None) -> bool:
        return (
            isinstance(self.catalog, TChouseCMetadataCatalog)
            and credential is not None
            and credential.datasource == "tchouse-c"
        )

    def _probe_query_access(
        self,
        expression: exp.Expression,
        credential: CredentialRef,
        sql_context: str | None = None,
    ) -> list[ValidationIssue]:
        target = parse_clickhouse_jdbc_url(credential.jdbc_url)
        probe_sql = f"SELECT * FROM ({self._normalize_sql(expression)}) AS _mcp_query_probe LIMIT 0"
        probe_query_id = f"metadata_probe_query_{uuid4().hex}"
        started = monotonic()
        try:
            execute_clickhouse_json(
                target=target,
                sql=probe_sql,
                query_id=probe_query_id,
                timeout_seconds=min(self.settings.query_timeout_seconds, 15),
            )
        except HTTPError as exc:
            issue = _read_probe_http_error(
                exc, target.password, probe_query_id,
                sql_context if sql_context is not None else self._normalize_sql(expression),
            )
        except TimeoutError:
            issue = _connection_probe_issue(probe_query_id, timeout=True)
        except URLError as exc:
            issue = _connection_probe_issue(
                probe_query_id, timeout=isinstance(exc.reason, TimeoutError),
            )
        except ConnectionError:
            issue = _connection_probe_issue(probe_query_id, timeout=False)
        except Exception:
            issue = ValidationIssue(
                code="internal_error",
                severity="error",
                message="TChouse-C 查询级预检发生内部错误",
                suggested_action="请联系 Data MCP 维护方检查查询级预检服务",
                failure_stage="query_access_probe",
                probe_query_id=probe_query_id,
                retryable=False,
            )
        else:
            return []
        issue.elapsed_ms = max(0, int((monotonic() - started) * 1000))
        return [issue]

    def _partition_issues(
        self,
        expression: exp.Expression,
        datasource: str,
        tables: list[str],
        table_metas: dict[str, TableMeta],
    ) -> list[ValidationIssue]:
        issues: list[ValidationIssue] = []
        for table_name in tables:
            table = table_metas.get(table_name)
            if not table or not table.partition_fields:
                continue
            table_nodes = [
                node for node in expression.find_all(exp.Table)
                if _table_name(node) == table_name
            ]
            if not table_nodes or not all(
                _table_has_partition_predicate(node, table.partition_fields)
                for node in table_nodes
            ):
                issues.append(
                    ValidationIssue(
                        code="missing_partition_filter",
                        severity="error",
                        message=f"{table_name} 必须带分区过滤条件：{', '.join(table.partition_fields)}",
                        suggested_action="补充明确的业务日期或分区范围",
                    )
                )
        return issues

    def _finish(
        self,
        datasource: str,
        normalized_sql: str | None,
        tables: list[str],
        columns: list[str],
        issues: list[ValidationIssue],
        effective_limit: int | None = None,
    ) -> SqlValidationResult:
        has_error = any(issue.severity == "error" for issue in issues)
        return SqlValidationResult(
            status=Status.VALIDATION_ERROR if has_error else Status.SUCCESS,
            datasource=datasource,
            normalized_sql=None if has_error else normalized_sql,
            effective_limit=None if has_error else effective_limit,
            tables=tables,
            columns=columns,
            issues=issues,
        )

    def _bounded_sql(
        self, expression: exp.Expression, max_rows: int, default_rows: int
    ) -> tuple[str, bool, bool, int]:
        bounded = expression.copy()
        root_limit = bounded.args.get("limit")
        if root_limit is None:
            bounded.set("limit", exp.Limit(expression=exp.Literal.number(default_rows)))
            return self._normalize_sql(bounded), True, False, default_rows

        limit_expression = root_limit.args.get("expression")
        limit_value: int | None = None
        if isinstance(limit_expression, exp.Literal) and not limit_expression.is_string:
            try:
                limit_value = int(limit_expression.this)
            except (TypeError, ValueError):
                limit_value = None
        if limit_value is not None and 0 <= limit_value <= max_rows:
            return self._normalize_sql(bounded), False, False, limit_value

        root_limit.set("expression", exp.Literal.number(max_rows))
        return self._normalize_sql(bounded), False, True, max_rows

    def _normalize_sql(self, expression: exp.Expression) -> str:
        return expression.sql(dialect=self.dialect, pretty=False)

    @staticmethod
    def _is_show_command(expression: exp.Expression) -> bool:
        return isinstance(expression, exp.Command) and str(expression.this).upper() == "SHOW"


def _table_name(table: exp.Table) -> str:
    database = table.db
    if database:
        return f"{database}.{table.name}".lower()
    return table.name.lower()


def _table_has_partition_predicate(
    table: exp.Table,
    partition_fields: list[str],
) -> bool:
    """Require a partition column in this table's WHERE/PREWHERE predicate.

    Merely projecting or grouping by a partition column does not constrain a
    scan. For joins, an unqualified column is intentionally not accepted: the
    validator must be able to prove which physical table the predicate limits.
    """
    select = table.find_ancestor(exp.Select)
    if select is None:
        return False
    predicates = [
        predicate
        for predicate in (select.args.get("where"), select.args.get("prewhere"))
        if isinstance(predicate, exp.Expression)
    ]
    if not predicates:
        return False

    tables_in_scope = [
        candidate
        for candidate in select.find_all(exp.Table)
        if candidate.find_ancestor(exp.Select) is select
    ]
    allow_unqualified = len(tables_in_scope) == 1
    accepted_qualifiers = {
        value.lower()
        for value in (table.alias_or_name, table.name)
        if value
    }
    required = {field.lower() for field in partition_fields}

    for predicate in predicates:
        for column in predicate.find_all(exp.Column):
            if column.find_ancestor(exp.Select) is not select:
                continue
            if column.name.lower() not in required:
                continue
            qualifier = column.table.lower() if column.table else ""
            if (not qualifier and allow_unqualified) or qualifier in accepted_qualifiers:
                return True
    return False


def _minimal_table_meta(full_name: str) -> TableMeta:
    if "." in full_name:
        database, table = full_name.rsplit(".", maxsplit=1)
    else:
        database, table = "", full_name
    return TableMeta(database=database, table=table)


def _is_allowed_show_command(expression: exp.Expression) -> bool:
    suffix = expression.args.get("expression")
    raw_suffix = str(suffix.this) if isinstance(suffix, exp.Literal) else str(suffix or "")
    without_comments = re.sub(r"/\*.*?\*/|--[^\r\n]*", " ", raw_suffix, flags=re.DOTALL)
    normalized_suffix = " ".join(without_comments.split())
    return ALLOWED_SHOW_PREFIX.match(normalized_suffix) is not None


def _has_query_settings_clause(expression: exp.Expression, sql: str) -> bool:
    if any(node.args.get("settings") is not None for node in expression.walk()):
        return True
    if isinstance(expression, exp.Command) and str(expression.this).upper() == "SHOW":
        return (
            SHOW_SETTINGS_CLAUSE.search(_strip_comments_and_single_quoted_content(sql))
            is not None
        )
    return False


def _strip_comments_and_single_quoted_content(sql: str) -> str:
    result: list[str] = []
    index = 0
    length = len(sql)
    while index < length:
        current = sql[index]
        following = sql[index + 1] if index + 1 < length else ""
        if current == "-" and following == "-":
            result.extend((" ", " "))
            index += 2
            while index < length and sql[index] not in "\r\n":
                result.append(" ")
                index += 1
            continue
        if current == "/" and following == "*":
            result.extend((" ", " "))
            index += 2
            while index < length:
                if sql[index] == "*" and index + 1 < length and sql[index + 1] == "/":
                    result.extend((" ", " "))
                    index += 2
                    break
                result.append("\n" if sql[index] == "\n" else " ")
                index += 1
            continue
        if current == "'":
            result.append(" ")
            index += 1
            while index < length:
                current = sql[index]
                following = sql[index + 1] if index + 1 < length else ""
                result.append("\n" if current == "\n" else " ")
                index += 1
                if current == "\\" and index < length:
                    result.append("\n" if sql[index] == "\n" else " ")
                    index += 1
                    continue
                if current == "'":
                    if following == "'":
                        result.append(" ")
                        index += 1
                        continue
                    break
            continue
        result.append(current)
        index += 1
    return "".join(result)


def _has_unsafe_system_users_projection(expression: exp.Expression) -> bool:
    if expression.find(exp.Columns) is not None or expression.find(exp.Apply) is not None:
        return True
    for star in expression.find_all(exp.Star):
        if not isinstance(star.parent, exp.Count):
            return True
    return False


def _read_probe_http_error(
    exc: HTTPError, password: str, probe_query_id: str, sql_context: str | None,
) -> ValidationIssue:
    # HTTPError exposes a response stream. Reading its error body can itself
    # time out or disconnect; exceptions inside an except block do not flow
    # through the sibling transport handlers in _probe_query_access.
    try:
        raw = exc.read(16385)
    except TimeoutError:
        issue = _connection_probe_issue(probe_query_id, timeout=True)
    except (URLError, ConnectionError) as read_error:
        issue = _connection_probe_issue(
            probe_query_id, timeout=isinstance(getattr(read_error, "reason", None), TimeoutError),
        )
    except Exception:
        message = ""
        issue = _classify_clickhouse_probe_error(
            message, http_status=exc.code, probe_query_id=probe_query_id,
        )
    else:
        text = raw[:16384].decode("utf-8", errors="replace")
        if password:
            text = text.replace(password, "[redacted]")
        complete = len(raw) <= 16384
        length = exc.headers.get("Content-Length") if exc.headers else None
        if length is not None:
            complete = complete and length.isdecimal() and len(raw) == int(length)
        try:
            raw.decode("utf-8", errors="strict")
        except UnicodeDecodeError:
            complete = False
        issue = _classify_clickhouse_probe_error(
            f"TChouse-C HTTP {exc.code}: {text.strip()}" if complete else "",
            http_status=exc.code, probe_query_id=probe_query_id,
        )
        issue.masked_message = mask_validation_message(text, sql_context) if complete else None
        issue._probe_audit = {"response_body": text, "body_complete": complete}
        return issue
    issue.http_status = exc.code
    issue._probe_audit = {"body_complete": False, "body_read_failed": True}
    return issue


def _connection_probe_issue(probe_query_id: str, *, timeout: bool) -> ValidationIssue:
    return ValidationIssue(
        code="datasource_timeout" if timeout else "datasource_unreachable",
        severity="error",
        message="只读预检等待响应超时" if timeout else "TChouse-C 网络连接失败",
        suggested_action=(
            "请检查网络、服务负载和查询开销后重新校验，勿原样连续重试"
            if timeout else "请检查 TChouse-C 网络、地址和服务状态后重试"
        ),
        failure_stage="query_access_probe",
        probe_query_id=probe_query_id,
        retryable=True,
    )


def _classify_clickhouse_probe_error(
    message: str,
    *,
    http_status: int,
    probe_query_id: str,
) -> ValidationIssue:
    error_name = _clickhouse_error_name(message)
    code_match = CLICKHOUSE_ERROR_CODE_PATTERN.match(message)
    diagnostics = {
        "failure_stage": "query_access_probe",
        "probe_query_id": probe_query_id,
        "http_status": http_status,
        "ck_error_code": (int(code_match[1]) if code_match and abs(int(code_match[1])) <= 9007199254740991 else None),
        "ck_error_name": error_name if error_name and re.fullmatch(r"[A-Z][A-Z0-9_]{0,63}", error_name) else None,
    }
    if error_name in CLICKHOUSE_PERMISSION_ERROR_NAMES:
        return ValidationIssue(
            code="permission_denied",
            severity="error",
            message="当前用户未通过 SQL 只读权限预检",
            suggested_action=(
                "请确认当前提问人的 TChouse-C 账号已被授权 SQL 涉及表和字段的 SELECT 权限"
            ),
            retryable=False,
            **diagnostics,
        )

    if error_name in CLICKHOUSE_SQL_ERROR_NAMES:
        return ValidationIssue(
            code="sql_error",
            severity="error",
            message="SQL 类型不兼容" if error_name == "NO_COMMON_TYPE" else "SQL 未通过数据引擎校验",
            suggested_action=(
                "请修正 SQL 中比较、UNION 等表达式的类型，按业务精度要求处理；勿原样重试"
                if error_name == "NO_COMMON_TYPE"
                else "请修正 SQL 的语法、字段引用或聚合规则后重新校验"
            ),
            retryable=False,
            **diagnostics,
        )

    if error_name in CLICKHOUSE_RESOURCE_ERROR_NAMES:
        concurrent = error_name == "TOO_MANY_SIMULTANEOUS_QUERIES"
        messages = {
            "MEMORY_LIMIT_EXCEEDED": "查询触发内存限制",
            "TOO_MANY_SIMULTANEOUS_QUERIES": "查询触发并发限制",
            "TIMEOUT_EXCEEDED": "查询触发执行时间限制",
            "TOO_SLOW": "查询触发执行速度限制",
            "QUOTA_EXCEEDED": "查询触发配额限制",
            "TOO_MANY_ROWS_OR_BYTES": "查询触发数据规模限制",
        }
        return ValidationIssue(
            code="resource_limit_exceeded",
            severity="error",
            message=messages[error_name],
            suggested_action=(
                "请等待并发下降后重新校验，避免连续重试"
                if concurrent else "请检查查询开销、配额及限制配置后重新校验，勿原样重试"
            ),
            retryable=concurrent,
            **diagnostics,
        )

    return ValidationIssue(
        code="datasource_error",
        severity="error",
        message="只读预检收到 HTTP 错误，具体原因未确定",
        suggested_action="请联系维护方按预检请求标识核对 CK 或代理日志，勿原样连续重试",
        retryable=False,
        **diagnostics,
    )


def _clickhouse_error_name(message: str) -> str | None:
    matches = CLICKHOUSE_ERROR_NAME_PATTERN.findall(message)
    return matches[-1] if matches else None


def _query_tables(expression: exp.Expression) -> tuple[list[str], list[ValidationIssue]]:
    cte_names = {cte.alias.lower() for cte in expression.find_all(exp.CTE) if cte.alias}
    tables: set[str] = set()
    issues: list[ValidationIssue] = []
    unsupported_functions: list[str] = []

    for table in expression.find_all(exp.Table):
        if not table.name:
            unsupported_functions.append(table.sql())
            continue
        if not table.db and table.name.lower() in cte_names:
            continue
        tables.add(_table_name(table))

    if unsupported_functions:
        issues.append(
            ValidationIssue(
                code="unsupported_table_function",
                severity="error",
                message="暂不支持在 FROM/JOIN 中使用数据源表函数",
                suggested_action=(
                    "请改为查询已授权的物理表或视图；当前表函数："
                    + "、".join(unsupported_functions)
                ),
            )
        )

    return sorted(tables), issues


def _candidate_tables(
    catalog: MetadataCatalog, table: str, credential: ResolvedPrincipal | None
) -> list[str]:
    candidates = catalog.suggest_tables(table, limit=5, credential=credential)
    return [candidate.full_name for candidate in candidates]


def _principal_label(credential: ResolvedPrincipal | None) -> str:
    if isinstance(credential, CredentialRef):
        return credential.tchouse_account
    if isinstance(credential, DlcPrincipalRef):
        return "当前 CAM 身份"
    return "当前身份"
