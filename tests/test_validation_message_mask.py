import json
from pathlib import Path

import pytest

from ksher_agent_data_mcp.db.validation_message import mask_validation_message

# Independent synthetic SQL, values and dates; shared behavior cases, not live errors.
VECTORS = json.loads((Path(__file__).parent / "fixtures/validation-mask-vectors.json").read_text())


@pytest.mark.parametrize("case", VECTORS, ids=lambda case: case["name"])
def test_masks_untrusted_diagnostic_values(case):
    result = mask_validation_message(case["error"], case["sql"])
    assert result
    assert result.isascii()
    assert len(result) <= 300
    for value in case["absent"]:
        assert value not in result
    for value in case["present"]:
        assert value in result
    assert mask_validation_message(result, case["sql"]) == result


def test_mask_is_bounded_and_has_no_implicit_sql_identifier_cache():
    assert mask_validation_message("String " * 200, "SELECT sample_value")
    assert len(mask_validation_message("String " * 200, "SELECT sample_value")) <= 300
    assert mask_validation_message("x" * 16385, "SELECT sample_value") is None
    assert "first_column" in mask_validation_message("Unknown identifier first_column", "SELECT first_column")
    assert "first_column" not in mask_validation_message("Unknown identifier first_column", "SELECT second_column")
