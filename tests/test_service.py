import pytest

from ksher_agent_data_mcp.config import Settings
from ksher_agent_data_mcp.credentials.base import CredentialMappingUnavailable
from ksher_agent_data_mcp.dependencies import build_container
from ksher_agent_data_mcp.models.contracts import CredentialRef, QueryResult, Status
from ksher_agent_data_mcp.tools import service as service_module
from ksher_agent_data_mcp.tools.service import DataMcpService

SMOKE_TEST_SQL = (
    "SELECT count() AS cnt FROM analytics.metadata_dictionary "
    "WHERE ds = '2026-08-31'"
)
APP_ID = "cli_example"
SESSION_ID = "session_example"
HUMAN_AUDIT_CONTEXT = {"sender_type": "user", "session_id": SESSION_ID}


def issue_plan(
    service: DataMcpService,
    sql: str,
    datasource: str = "tchouse-c",
    union_id: str = "on_example_user",
) -> str:
    return service.query_plans.issue(
        union_id,
        sql,
        datasource,
        session_id=SESSION_ID,
        lark_app_id=APP_ID,
    )


def _validation_with_resolution_failure(monkeypatch, failure: Exception, datasource: str):
    service = DataMcpService(
        build_container(Settings(METADATA_PROVIDER="tchouse_c", CREDENTIAL_PROVIDER="memory"))
    )

    def fail_resolution(user, requested_datasource):
        assert requested_datasource == datasource
        raise failure

    monkeypatch.setattr(service.container.credentials, "resolve", fail_resolution)
    return service.validate_sql_for_user(
        request_user_union_id="on_example_user",
        request_user_open_id="ou_example_user",
        request_lark_app_id=APP_ID,
        sql=SMOKE_TEST_SQL,
        datasource=datasource,
        audit_context=HUMAN_AUDIT_CONTEXT,
    )


def test_validate_sql_for_user_accepts_indicator_dictionary_table(monkeypatch) -> None:
    service = DataMcpService(
        build_container(Settings(METADATA_PROVIDER="memory", CREDENTIAL_PROVIDER="memory"))
    )
    monkeypatch.setattr(
        service,
        "_resolve_validation_credential",
        lambda *args, **kwargs: CredentialRef(
            user_union_id="on_example_user",
            datasource="tchouse-c",
            tchouse_account="demo_tchouse_user",
            jdbc_url="clickhouse://example.internal:9440",
            password_secret_ref="memory://demo",
        ),
    )

    result = service.validate_sql_for_user(
        "on_example_user",
        "ou_example_user",
        SMOKE_TEST_SQL,
        request_lark_app_id=APP_ID,
        audit_context=HUMAN_AUDIT_CONTEXT,
    )

    assert result["status"] == Status.SUCCESS
    assert result["tables"] == ["analytics.metadata_dictionary"]
    assert result["sql_account_binding"] == {
        "datasource": "tchouse-c",
        "tables": ["analytics.metadata_dictionary"],
        "resolved_by": "mcp_union_id_mapping",
        "account_bound": True,
    }
    assert "demo_tchouse_user" not in str(result)
    assert "on_example_user" not in str(result)
    assert "tchouse_account" not in result["sql_account_binding"]


def test_validate_sql_for_user_rejects_indicator_dictionary_without_partition() -> None:
    service = DataMcpService(
        build_container(Settings(METADATA_PROVIDER="memory", CREDENTIAL_PROVIDER="memory"))
    )

    result = service.validate_sql_for_user(
        "on_example_user",
        "ou_example_user",
        "SELECT count() AS cnt FROM analytics.metadata_dictionary",
        request_lark_app_id=APP_ID,
        audit_context=HUMAN_AUDIT_CONTEXT,
    )

    assert result["status"] == Status.VALIDATION_ERROR
    assert any(issue["code"] == "missing_partition_filter" for issue in result["issues"])


def test_run_query_for_user_uses_supplied_verified_identity() -> None:
    service = DataMcpService(
        build_container(
            Settings(
                CREDENTIAL_PROVIDER="memory",
                CREDENTIAL_MEMORY_FILE="examples/credentials.example.json",
                METADATA_PROVIDER="memory",
                QUERY_EXECUTOR="dry_run",
            )
        )
    )

    result = service.run_query_for_user(
        request_user_union_id="on_example_user",
        request_user_open_id="ou_example_user",
        request_lark_app_id=APP_ID,
        sql=SMOKE_TEST_SQL,
        query_plan_id=issue_plan(service, SMOKE_TEST_SQL),
        audit_context=HUMAN_AUDIT_CONTEXT,
    )

    assert result["status"] == Status.SUCCESS
    assert result["datasource"] == "tchouse-c"
    assert result["tables"] == ["analytics.metadata_dictionary"]
    assert result["sql_account_binding"] == {
        "datasource": "tchouse-c",
        "tables": ["analytics.metadata_dictionary"],
        "resolved_by": "mcp_union_id_mapping",
        "account_bound": True,
    }
    assert "demo_tchouse_user" not in str(result)
    assert "on_example_user" not in str(result["sql_account_binding"])


def test_validated_plan_returns_canonical_result_context() -> None:
    service = DataMcpService(
        build_container(
            Settings(
                CREDENTIAL_PROVIDER="memory",
                CREDENTIAL_MEMORY_FILE="examples/credentials.example.json",
                METADATA_PROVIDER="memory",
                QUERY_EXECUTOR="dry_run",
            )
        )
    )
    validation = service.validate_sql_for_user(
        request_user_union_id="on_example_user",
        request_user_open_id="ou_example_user",
        request_lark_app_id=APP_ID,
        sql=SMOKE_TEST_SQL,
        audit_context=HUMAN_AUDIT_CONTEXT,
    )
    result = service.run_query_for_user(
        request_user_union_id="on_example_user",
        request_user_open_id="ou_example_user",
        request_lark_app_id=APP_ID,
        sql=SMOKE_TEST_SQL,
        query_plan_id=validation["query_plan_id"],
        audit_context=HUMAN_AUDIT_CONTEXT,
    )
    context = result["result_context"]
    assert context["provenance"] == "data_mcp_validated_query_plan"
    assert context["filter_predicates"] == ["ds = '2026-08-31'"]
    assert context["time_range_predicates"] == ["ds = '2026-08-31'"]
    assert context["integrity"]["algorithm"] == "sha256"
    assert context["returned_columns"]


@pytest.mark.parametrize(
    ("sql", "expected_injected", "expected_capped", "expected_limit"),
    [
        ("SELECT 1", False, False, None),
        ("SELECT 1 LIMIT 50", False, False, "LIMIT 50"),
        ("SELECT 1 LIMIT 5000", False, False, "LIMIT 5000"),
    ],
)
def test_run_query_reports_limit_policy_flags(
    sql: str,
    expected_injected: bool,
    expected_capped: bool,
    expected_limit: str | None,
) -> None:
    service = DataMcpService(
        build_container(
            Settings(
                CREDENTIAL_PROVIDER="memory",
                CREDENTIAL_MEMORY_FILE="examples/credentials.example.json",
                METADATA_PROVIDER="memory",
                QUERY_EXECUTOR="dry_run",
            )
        )
    )

    result = service.run_query_for_user(
        request_user_union_id="on_example_user",
        request_user_open_id="ou_example_user",
        request_lark_app_id=APP_ID,
        sql=sql,
        query_plan_id=issue_plan(service, sql),
        audit_context=HUMAN_AUDIT_CONTEXT,
    )

    assert result["status"] == Status.SUCCESS
    assert result["limit_injected"] is expected_injected
    assert result["limit_capped"] is expected_capped
    assert result["effective_limit"] == (
        int(expected_limit.removeprefix("LIMIT ")) if expected_limit else None
    )
    if expected_limit:
        assert expected_limit in result["sql"]
    else:
        assert "LIMIT" not in result["sql"]


@pytest.mark.parametrize(
    (
        "row_count",
        "rows_before_limit",
        "executor_truncated",
        "expected_truncated",
        "expected_uncertain",
    ),
    [
        (199, None, False, False, False),
        (200, None, False, True, True),
        (200, 200, False, True, True),
        (200, 201, False, True, False),
    ],
)
def test_run_query_fails_closed_when_limit_metadata_cannot_prove_completeness(
    monkeypatch,
    row_count: int,
    rows_before_limit: int | None,
    executor_truncated: bool,
    expected_truncated: bool,
    expected_uncertain: bool,
) -> None:
    events = []
    monkeypatch.setattr(service_module.audit_logger, "emit", events.append)
    service = DataMcpService(
        build_container(
            Settings(
                CREDENTIAL_PROVIDER="memory",
                CREDENTIAL_MEMORY_FILE="examples/credentials.example.json",
                METADATA_PROVIDER="memory",
                QUERY_EXECUTOR="dry_run",
            )
        )
    )

    def fake_run(credential, sql, timeout_seconds, max_rows=None):
        return QueryResult(
            status=Status.SUCCESS,
            query_id="q_" + "1" * 32,
            datasource=credential.datasource,
            sql=sql,
            row_count=row_count,
            rows_before_limit_at_least=rows_before_limit,
            truncated=executor_truncated,
        )

    monkeypatch.setattr(service.container.executor, "run", fake_run)
    sql = "SELECT 1"
    bounded_context = {**HUMAN_AUDIT_CONTEXT, "query_max_rows": "200"}
    result = service.run_query_for_user(
        request_user_union_id="on_example_user",
        request_user_open_id="ou_example_user",
        request_lark_app_id=APP_ID,
        sql=sql,
        query_plan_id=issue_plan(service, sql),
        audit_context=bounded_context,
    )

    assert result["effective_limit"] == 200
    assert result["truncated"] is expected_truncated
    assert result["truncation_uncertain"] is expected_uncertain
    if expected_truncated:
        assert "上限 200 行" in result["limit_notice"]
        assert "数据部门" in result["limit_notice"]
    else:
        assert result["limit_notice"] is None
    select_event = next(event for event in events if event.event_type == "select")
    assert select_event.detail["effective_limit"] == 200
    assert select_event.detail["truncated"] is expected_truncated
    assert select_event.detail["truncation_uncertain"] is expected_uncertain


@pytest.mark.parametrize(
    ("rows_before_limit", "expected_notice"),
    [(10, False), (1000, True)],
)
def test_run_query_preserves_user_top_n_semantics(
    monkeypatch, rows_before_limit: int, expected_notice: bool
) -> None:
    events = []
    monkeypatch.setattr(service_module.audit_logger, "emit", events.append)
    service = DataMcpService(
        build_container(
            Settings(
                CREDENTIAL_PROVIDER="memory",
                CREDENTIAL_MEMORY_FILE="examples/credentials.example.json",
                METADATA_PROVIDER="memory",
                QUERY_EXECUTOR="dry_run",
            )
        )
    )

    def fake_run(credential, sql, timeout_seconds, max_rows=None):
        return QueryResult(
            status=Status.SUCCESS,
            query_id="q_" + "2" * 32,
            datasource=credential.datasource,
            sql=sql,
            row_count=10,
            rows_before_limit_at_least=rows_before_limit,
        )

    monkeypatch.setattr(service.container.executor, "run", fake_run)
    sql = "SELECT 1 AS number ORDER BY number LIMIT 10"
    result = service.run_query_for_user(
        request_user_union_id="on_example_user",
        request_user_open_id="ou_example_user",
        request_lark_app_id=APP_ID,
        sql=sql,
        query_plan_id=issue_plan(service, sql),
        audit_context=HUMAN_AUDIT_CONTEXT,
    )

    assert result["effective_limit"] == 10
    assert result["limit_injected"] is False
    assert result["limit_capped"] is False
    assert result["truncated"] is False
    assert result["truncation_uncertain"] is False
    assert result["user_limit_reached"] is True
    assert result["limit_notice"] is None
    if expected_notice:
        assert "检测到仍有更多行" in result["user_limit_notice"]
        assert "不能用于全量汇总" in result["user_limit_notice"]
    else:
        assert result["user_limit_notice"] is None
    select_event = next(event for event in events if event.event_type == "select")
    assert select_event.detail["user_limit_reached"] is True
    assert select_event.detail["user_limit_notice"] == result["user_limit_notice"]


def test_run_query_preserves_user_limit_above_old_service_ceiling(monkeypatch) -> None:
    service = DataMcpService(
        build_container(
            Settings(
                CREDENTIAL_PROVIDER="memory",
                CREDENTIAL_MEMORY_FILE="examples/credentials.example.json",
                METADATA_PROVIDER="memory",
                QUERY_EXECUTOR="dry_run",
            )
        )
    )

    def fake_run(credential, sql, timeout_seconds, max_rows=None):
        return QueryResult(
            status=Status.SUCCESS,
            query_id="q_" + "4" * 32,
            datasource=credential.datasource,
            sql=sql,
            row_count=1000,
            rows_before_limit_at_least=5000,
        )

    monkeypatch.setattr(service.container.executor, "run", fake_run)
    sql = "SELECT 1 LIMIT 5000"
    result = service.run_query_for_user(
        request_user_union_id="on_example_user",
        request_user_open_id="ou_example_user",
        request_lark_app_id=APP_ID,
        sql=sql,
        query_plan_id=issue_plan(service, sql),
        audit_context=HUMAN_AUDIT_CONTEXT,
    )

    assert result["effective_limit"] == 5000
    assert result["limit_injected"] is False
    assert result["limit_capped"] is False
    assert result["truncated"] is False
    assert result["truncation_uncertain"] is False
    assert result["user_limit_reached"] is False
    assert result["limit_notice"] is None


def test_amber_trial_caps_user_limit_and_marks_service_truncation(monkeypatch) -> None:
    service = DataMcpService(
        build_container(
            Settings(
                CREDENTIAL_PROVIDER="memory",
                CREDENTIAL_MEMORY_FILE="examples/credentials.example.json",
                METADATA_PROVIDER="memory",
                QUERY_EXECUTOR="dry_run",
            )
        )
    )

    def fake_run(credential, sql, timeout_seconds, max_rows=None):
        return QueryResult(
            status=Status.SUCCESS,
            query_id="q_" + "3" * 32,
            datasource=credential.datasource,
            sql=sql,
            row_count=20,
            rows_before_limit_at_least=100,
        )

    monkeypatch.setattr(service.container.executor, "run", fake_run)
    sql = "SELECT 1 LIMIT 100"
    audit_context = {
        "caller_source": "amber",
        "sender_type": "user",
        "session_id": "amber:run_trial",
        "turn_id": "run_trial",
        "trust_domain": "test-host:service-user:amber",
        "query_max_rows": "20",
    }
    validation = service.validate_sql_for_user(
        "on_example_user", None, sql, audit_context=audit_context
    )
    result = service.run_query_for_user(
        request_user_union_id="on_example_user",
        request_user_open_id=None,
        sql=sql,
        query_plan_id=validation["query_plan_id"],
        audit_context=audit_context,
    )

    assert result["effective_limit"] == 20
    assert result["limit_injected"] is False
    assert result["limit_capped"] is True
    assert result["truncated"] is True
    assert result["truncation_uncertain"] is False
    assert result["user_limit_reached"] is False
    assert "上限 20 行" in result["limit_notice"]


def test_amber_trial_query_reports_injected_twenty_row_limit() -> None:
    service = DataMcpService(
        build_container(
            Settings(
                CREDENTIAL_PROVIDER="memory",
                CREDENTIAL_MEMORY_FILE="examples/credentials.example.json",
                METADATA_PROVIDER="memory",
                QUERY_EXECUTOR="dry_run",
            )
        )
    )
    sql = "SELECT 1"
    audit_context = {
        "caller_source": "amber",
        "sender_type": "user",
        "session_id": "amber:run_trial",
        "turn_id": "run_trial",
        "trust_domain": "test-host:service-user:amber",
        "query_max_rows": "20",
    }
    validation = service.validate_sql_for_user(
        "on_example_user",
        None,
        sql,
        audit_context=audit_context,
    )

    result = service.run_query_for_user(
        request_user_union_id="on_example_user",
        request_user_open_id=None,
        sql=sql,
        query_plan_id=validation["query_plan_id"],
        audit_context=audit_context,
    )

    assert result["status"] == Status.SUCCESS
    assert result["limit_injected"] is True
    assert result["limit_capped"] is False
    assert "LIMIT 20" in result["sql"]


def test_run_query_for_user_rejects_mismatched_tchouse_account() -> None:
    service = DataMcpService(
        build_container(
            Settings(
                CREDENTIAL_PROVIDER="memory",
                CREDENTIAL_MEMORY_FILE="examples/credentials.example.json",
                METADATA_PROVIDER="memory",
                QUERY_EXECUTOR="dry_run",
            )
        )
    )

    result = service.run_query_for_user(
        request_user_union_id="on_example_user",
        request_user_open_id="ou_example_user",
        request_lark_app_id=APP_ID,
        request_user_tchouse_account="other_user",
        sql=SMOKE_TEST_SQL,
        query_plan_id=issue_plan(service, SMOKE_TEST_SQL),
        audit_context=HUMAN_AUDIT_CONTEXT,
    )

    assert result["status"] == Status.VALIDATION_ERROR
    assert any(issue["code"] == "account_mismatch" for issue in result["issues"])


def test_run_query_for_user_accepts_matching_tchouse_account() -> None:
    service = DataMcpService(
        build_container(
            Settings(
                CREDENTIAL_PROVIDER="memory",
                CREDENTIAL_MEMORY_FILE="examples/credentials.example.json",
                METADATA_PROVIDER="memory",
                QUERY_EXECUTOR="dry_run",
            )
        )
    )

    result = service.run_query_for_user(
        request_user_union_id="on_example_user",
        request_user_open_id="ou_example_user",
        request_lark_app_id=APP_ID,
        request_user_tchouse_account="demo_tchouse_user",
        sql=SMOKE_TEST_SQL,
        query_plan_id=issue_plan(service, SMOKE_TEST_SQL),
        audit_context=HUMAN_AUDIT_CONTEXT,
    )

    assert result["status"] == Status.SUCCESS
    assert result["sql_account_binding"]["account_bound"] is True
    assert "tchouse_account" not in result["sql_account_binding"]


def test_run_query_for_user_rejects_missing_union_id() -> None:
    service = DataMcpService(
        build_container(
            Settings(
                CREDENTIAL_PROVIDER="memory",
                CREDENTIAL_MEMORY_FILE="examples/credentials.example.json",
                METADATA_PROVIDER="memory",
                QUERY_EXECUTOR="dry_run",
            )
        )
    )

    result = service.run_query_for_user(
        request_user_union_id=" ",
        request_user_open_id="ou_example_user",
        sql=SMOKE_TEST_SQL,
        query_plan_id="",
    )

    assert result["status"] == Status.VALIDATION_ERROR
    assert any(issue["code"] == "missing_union_id" for issue in result["issues"])


def test_validate_sql_for_user_rejects_missing_union_id() -> None:
    service = DataMcpService(
        build_container(Settings(METADATA_PROVIDER="memory", CREDENTIAL_PROVIDER="memory"))
    )

    result = service.validate_sql_for_user(
        request_user_union_id=" ",
        request_user_open_id="ou_example_user",
        sql=SMOKE_TEST_SQL,
    )

    assert result["status"] == Status.VALIDATION_ERROR
    assert any(issue["code"] == "missing_union_id" for issue in result["issues"])


def test_validate_sql_for_user_does_not_cache_identity(monkeypatch) -> None:
    events = []
    monkeypatch.setattr(service_module.audit_logger, "emit", events.append)
    service = DataMcpService(
        build_container(Settings(METADATA_PROVIDER="memory", CREDENTIAL_PROVIDER="memory"))
    )

    first = service.validate_sql_for_user(
        request_user_union_id="on_first_user",
        request_user_open_id="ou_first_user",
        request_lark_app_id=APP_ID,
        sql=SMOKE_TEST_SQL,
        audit_context=HUMAN_AUDIT_CONTEXT,
    )
    second = service.validate_sql_for_user(
        request_user_union_id="on_second_user",
        request_user_open_id="ou_second_user",
        request_lark_app_id=APP_ID,
        sql=SMOKE_TEST_SQL,
        audit_context=HUMAN_AUDIT_CONTEXT,
    )

    assert first["status"] == Status.SUCCESS
    assert second["status"] == Status.SUCCESS
    assert [event.union_id for event in events] == ["on_first_user", "on_second_user"]
    assert [event.feishu_user_id for event in events] == ["ou_first_user", "ou_second_user"]


def test_validate_sql_for_user_audits_lark_app_id(monkeypatch) -> None:
    events = []
    monkeypatch.setattr(service_module.audit_logger, "emit", events.append)
    service = DataMcpService(
        build_container(Settings(METADATA_PROVIDER="memory", CREDENTIAL_PROVIDER="memory"))
    )

    result = service.validate_sql_for_user(
        request_user_union_id=" on_example_user ",
        request_user_open_id=" ou_example_user ",
        request_lark_app_id=" cli_example ",
        sql=SMOKE_TEST_SQL,
        audit_context=HUMAN_AUDIT_CONTEXT,
    )

    assert result["status"] == Status.SUCCESS
    assert events
    assert events[0].union_id == "on_example_user"
    assert events[0].feishu_user_id == "ou_example_user"
    assert events[0].lark_app_id == "cli_example"


def test_validate_probe_diagnostics_survive_response_and_audit(monkeypatch) -> None:
    from io import BytesIO
    from urllib.error import HTTPError
    from ksher_agent_data_mcp.db import sql_guard as guard_module

    events = []
    probe_ids = []
    marker = "SYNTHETIC_PRIVATE_DRIVER_TEXT"
    monkeypatch.setattr(service_module.audit_logger, "emit", events.append)
    service = DataMcpService(build_container(Settings(
        METADATA_PROVIDER="tchouse_c", CREDENTIAL_PROVIDER="memory",
        REQUIRE_PARTITION_FILTER=False,
    )))
    monkeypatch.setattr(service, "_resolve_validation_credential", lambda *args: CredentialRef(
        user_union_id="on_example_user", datasource="tchouse-c",
        tchouse_account="synthetic_user",
        jdbc_url="clickhouse://synthetic.invalid:8123?user=synthetic_user&password=synthetic_test_password",
        password_secret_ref="memory://synthetic",
    ))

    def fail_probe(target, sql, query_id, timeout_seconds):
        probe_ids.append(query_id)
        raise HTTPError("http://synthetic.invalid", 500, "Synthetic", None, BytesIO(
            f"Code: 386. DB::Exception: {marker} (NO_COMMON_TYPE) (version 23.8)".encode(),
        ))

    monkeypatch.setattr(guard_module, "execute_clickhouse_json", fail_probe)
    result = service.validate_sql_for_user(
        "on_example_user", "ou_example_user", "SELECT sample_value FROM synthetic.events",
        request_lark_app_id=APP_ID, audit_context=HUMAN_AUDIT_CONTEXT,
    )
    assert result["status"] == Status.VALIDATION_ERROR
    issue = result["issues"][0]
    assert issue["code"] == "sql_error"
    assert [issue["probe_query_id"]] == probe_ids
    assert issue["ck_error_name"] == "NO_COMMON_TYPE"
    assert issue["ck_error_code"] == 386
    assert issue["retryable"] is False
    audit = next(event for event in events if event.event_type == "validate_sql")
    diagnostics = audit.detail["probe_diagnostics"]
    assert diagnostics == [{key: issue[key] for key in (
        "code", "failure_stage", "probe_query_id", "http_status", "ck_error_code",
        "ck_error_name", "retryable", "elapsed_ms",
    )}]
    assert marker not in str(result)
    assert marker not in str(audit.detail)
    assert set(audit.detail["probe_error_details"][0]) == {"probe_query_id", "body_complete"}
    assert audit.detail["probe_error_details"][0]["body_complete"] is True
    assert "_probe_audit" not in str(result)
    assert marker not in issue["masked_message"]
    assert issue["elapsed_ms"] >= 0


def test_validate_sql_for_user_audits_caller_context(monkeypatch) -> None:
    events = []
    monkeypatch.setattr(service_module.audit_logger, "emit", events.append)
    service = DataMcpService(
        build_container(Settings(METADATA_PROVIDER="memory", CREDENTIAL_PROVIDER="memory"))
    )

    result = service.validate_sql_for_user(
        request_user_union_id="on_example_user",
        request_user_open_id="ou_example_user",
        request_lark_app_id="cli_example",
        sql=SMOKE_TEST_SQL,
        audit_context={
            "caller_source": "schedule_creator",
            "sender_type": "bot",
            "session_id": SESSION_ID,
            "task_id": "task_123",
            "captured_at": "2026-09-01T10:00:00Z",
        },
    )

    assert result["status"] == Status.SUCCESS
    assert events[0].detail["caller_source"] == "schedule_creator"
    assert events[0].detail["sender_type"] == "bot"
    assert events[0].detail["task_id"] == "task_123"
    assert events[0].detail["captured_at"] == "2026-09-01T10:00:00Z"


def test_run_query_for_user_rejects_explicit_bot_without_schedule(monkeypatch) -> None:
    events = []
    monkeypatch.setattr(service_module.audit_logger, "emit", events.append)
    service = DataMcpService(
        build_container(Settings(METADATA_PROVIDER="memory", CREDENTIAL_PROVIDER="memory"))
    )

    result = service.run_query_for_user(
        request_user_union_id="on_bot_user",
        request_user_open_id="ou_bot_user",
        sql=SMOKE_TEST_SQL,
        query_plan_id="",
        audit_context={"sender_type": "bot"},
    )

    assert result["status"] == Status.VALIDATION_ERROR
    assert any(issue["code"] == "trusted_human_or_schedule_required" for issue in result["issues"])
    assert events
    assert events[0].detail["sender_type"] == "bot"


def test_run_query_for_user_rejects_unknown_legacy_identity(monkeypatch) -> None:
    events = []
    monkeypatch.setattr(service_module.audit_logger, "emit", events.append)
    service = DataMcpService(
        build_container(
            Settings(
                METADATA_PROVIDER="memory",
                CREDENTIAL_PROVIDER="memory",
            )
        )
    )

    result = service.run_query_for_user(
        request_user_union_id="on_legacy_sender",
        request_user_open_id="ou_legacy_sender",
        sql=SMOKE_TEST_SQL,
        query_plan_id="",
    )

    assert result["status"] == Status.VALIDATION_ERROR
    assert any(issue["code"] == "trusted_human_or_schedule_required" for issue in result["issues"])
    assert events[0].detail["sender_type"] == "unknown_legacy"


def test_validate_sql_for_user_redacts_schema_detail_for_unknown_legacy_sender() -> None:
    service = DataMcpService(
        build_container(
            Settings(
                CREDENTIAL_PROVIDER="memory",
                CREDENTIAL_MEMORY_FILE="examples/credentials.example.json",
                METADATA_PROVIDER="memory",
            )
        )
    )

    result = service.validate_sql_for_user(
        request_user_union_id="on_example_user",
        request_user_open_id="ou_example_user",
        request_lark_app_id=APP_ID,
        sql=SMOKE_TEST_SQL,
    )

    assert result["status"] == Status.VALIDATION_ERROR
    assert result["schema_detail_redacted"] is True
    assert result["permission_scope"] == "user_identity"
    assert [issue["code"] for issue in result["issues"]] == [
        "trusted_human_or_schedule_required"
    ]
    assert "table_access_allowed" not in result
    assert "tables" not in result
    assert "columns" not in result
    assert "normalized_sql" not in result
    assert "sql_account_binding" not in result


def test_run_query_for_user_allows_schedule_creator_with_task_id() -> None:
    service = DataMcpService(
        build_container(
            Settings(
                CREDENTIAL_PROVIDER="memory",
                CREDENTIAL_MEMORY_FILE="examples/credentials.example.json",
                METADATA_PROVIDER="memory",
                QUERY_EXECUTOR="dry_run",
            )
        )
    )

    result = service.run_query_for_user(
        request_user_union_id="on_example_user",
        request_user_open_id="ou_example_user",
        request_lark_app_id=APP_ID,
        sql=SMOKE_TEST_SQL,
        audit_context={
            "caller_source": "schedule_creator",
            "sender_type": "bot",
            "session_id": SESSION_ID,
            "task_id": "task_123",
        },
        query_plan_id=service.query_plans.issue(
            "on_example_user",
            SMOKE_TEST_SQL,
            "tchouse-c",
            session_id=SESSION_ID,
            lark_app_id=APP_ID,
            task_id="task_123",
        ),
    )

    assert result["status"] == Status.SUCCESS


def test_run_query_for_user_returns_not_found_when_credential_mapping_missing() -> None:
    service = DataMcpService(
        build_container(
            Settings(
                CREDENTIAL_PROVIDER="memory",
                CREDENTIAL_MEMORY_FILE="examples/credentials.example.json",
                METADATA_PROVIDER="memory",
                QUERY_EXECUTOR="dry_run",
            )
        )
    )

    result = service.run_query_for_user(
        request_user_union_id="on_missing_user",
        request_user_open_id="ou_missing_user",
        request_lark_app_id=APP_ID,
        sql=SMOKE_TEST_SQL,
        query_plan_id=issue_plan(service, SMOKE_TEST_SQL, union_id="on_missing_user"),
        audit_context=HUMAN_AUDIT_CONTEXT,
    )

    assert result["status"] == Status.NOT_FOUND
    assert "账号映射" in result["message"]
    assert result["issues"][0]["code"] == "account_mapping_unavailable"
    assert result["sql_account_binding"]["unresolved_reason"] == "account_mapping_unavailable"


def test_validation_reports_account_mapping_unavailable(monkeypatch) -> None:
    result = _validation_with_resolution_failure(
        monkeypatch,
        CredentialMappingUnavailable("tchouse-c"),
        "tchouse-c",
    )

    assert result["status"] == Status.NOT_FOUND
    assert result["issues"][0]["code"] == "account_mapping_unavailable"
    assert result["sql_account_binding"] == {
        "datasource": "tchouse-c",
        "tables": [],
        "resolved_by": None,
        "account_bound": False,
        "unresolved_reason": "account_mapping_unavailable",
    }


@pytest.mark.parametrize("operation", ["validate", "run", "export"])
def test_public_query_entry_rejects_tchouse_d_before_credential_resolution(
    monkeypatch, operation: str
) -> None:
    events = []
    monkeypatch.setattr(service_module.audit_logger, "emit", events.append)
    service = DataMcpService(
        build_container(Settings(METADATA_PROVIDER="tchouse_c", CREDENTIAL_PROVIDER="memory"))
    )
    resolver_calls = 0

    def record_resolution(*args, **kwargs):
        nonlocal resolver_calls
        resolver_calls += 1
        raise AssertionError("public datasource allowlist must run before credentials.resolve")

    monkeypatch.setattr(service.container.credentials, "resolve", record_resolution)
    common = {
        "request_user_union_id": "on_example_user",
        "request_user_open_id": "ou_example_user",
        "request_lark_app_id": APP_ID,
        "sql": SMOKE_TEST_SQL,
        "datasource": "tchouse-d",
        "audit_context": HUMAN_AUDIT_CONTEXT,
    }
    unsupported_plan = service.query_plans.issue(
        "on_example_user",
        SMOKE_TEST_SQL,
        "tchouse-d",
        session_id=SESSION_ID,
        lark_app_id=APP_ID,
    )
    if operation == "validate":
        result = service.validate_sql_for_user(**common)
    elif operation == "run":
        result = service.run_query_for_user(**common, query_plan_id=unsupported_plan)
    else:
        result = service.export_query_to_excel_file(**common, query_plan_id=unsupported_plan)

    assert result["status"] == Status.VALIDATION_ERROR
    assert result["issues"][0]["code"] == "unsupported_datasource"
    assert resolver_calls == 0
    rejection_events = [event for event in events if event.event_type == "query_plan_rejected"]
    assert len(rejection_events) == 1
    assert rejection_events[0].detail["issue_codes"] == ["unsupported_datasource"]
