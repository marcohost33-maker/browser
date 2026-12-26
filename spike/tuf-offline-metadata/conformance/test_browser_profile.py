"""The plugin must refuse every result that expected-results.json does not describe.

`false` plays a client that fails at once, so each suite test stops at its first call. Run
from the root of the suite, see README.md.
"""
import copy
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).parent
EXPECTED = json.loads((HERE / "expected-results.json").read_text("utf-8"))
FAILS = "test_artifact_cache"  # with a client that always fails
FAILS_AT = "assert client.init_client(init_data) == 0"
PASSES = "test_update_timestamp"  # tests the simulator, needs no client


def run(tmp_path: Path, only: str, differs: dict[str, str], tests_run: int = 0) -> tuple[int, str]:
    expected = copy.deepcopy(EXPECTED)
    expected["differs"] = [{"reason": "self-test", "tests": differs}]
    expected["suite"]["tests_run"] += tests_run
    path = tmp_path / "expected.json"
    path.write_text(json.dumps(expected), "utf-8")
    result = subprocess.run(
        [sys.executable, "-m", "pytest", "-q", "-p", "no:cacheprovider", "-p", "browser_profile",
         "tuf_conformance", "-k", only, "--entrypoint", "/bin/false"],
        env={**os.environ, "BROWSER_EXPECTED_RESULTS": str(path)},
        capture_output=True, text=True, timeout=60, check=False,
    )
    return result.returncode, result.stdout + result.stderr


@pytest.mark.parametrize(("only", "differs", "tests_run", "code", "message"), [
    (FAILS, {FAILS: FAILS_AT}, 0, 0, "1 xfailed"),
    (PASSES, {}, 0, 0, "1 passed"),
    (FAILS, {}, 0, 1, "1 failed"),
    (FAILS, {FAILS: "assert client.refresh(init_data) == 0"}, 0, 1, "1 failed"),
    (PASSES, {PASSES: FAILS_AT}, 0, 1, "passed, but expected-results.json says it differs"),
    (PASSES, {"test_that_does_not_exist": FAILS_AT}, 0, 4, "names tests the suite does not have"),
    (PASSES, {}, 1, 4, "tests to run, expected"),
], ids=["expected failure", "expected pass", "unexpected failure", "failure elsewhere",
        "unexpected pass", "unknown test", "wrong number of tests"])
def test_result(tmp_path: Path, only: str, differs: dict[str, str], tests_run: int, code: int, message: str) -> None:
    returncode, output = run(tmp_path, only, differs, tests_run)
    assert (returncode, message in output) == (code, True), output
