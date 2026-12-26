"""pytest plugin: runs the official TUF conformance suite in the profile of this project.

The suite itself stays unchanged. This plugin
- lets its repository simulator publish what the profile requires: Ed25519 keys, spec
  version 1.0.35, length and hash in every metadata descriptor;
- leaves out the tests of `not_in_profile` in expected-results.json;
- expects each test of `differs` to fail, and at the named statement. If it passes, or
  fails anywhere else, that is an error, like the failure of any other test;
- refuses a run whose number of tests is not the expected one.
"""
import json
import os
from fnmatch import fnmatchcase
from pathlib import Path

import pytest
import tuf.api._payload as payload
from tuf_conformance._internal import repository_simulator as simulator
from tuf_conformance._internal.client_runner import ClientRunner

# The variable is for test_browser_profile.py only.
EXPECTED_PATH = os.environ.get("BROWSER_EXPECTED_RESULTS") or Path(__file__).with_name("expected-results.json")
EXPECTED = json.loads(Path(EXPECTED_PATH).read_text("utf-8"))
SPEC_VERSION = EXPECTED["profile"]["spec_version"]
DIFFERENCE = pytest.StashKey[tuple[str, str]]()
TOP_LEVEL_ROLES = ("root", "snapshot", "targets", "timestamp")

payload.SPECIFICATION_VERSION[:] = SPEC_VERSION.split(".")
simulator.SPEC_VER = SPEC_VERSION
simulator.RepositorySimulator.new_signer.__defaults__ = ("ed25519", "ed25519")
simulator.RepositorySimulator.compute_metafile_hashes_length = property(
    lambda _: True, lambda _, __: None
)


def trusted_roles(self: ClientRunner) -> list[tuple[str, int]]:
    """As in the suite, which reads every *.json in the metadata directory as a role; this
    client also keeps the marker rollback-reset.json there."""
    versions = ((role, self.version(role)) for role in TOP_LEVEL_ROLES)
    return [(role, version) for role, version in versions if version is not None]


ClientRunner.trusted_roles = trusted_roles


def compact(source: object) -> str:
    return " ".join(str(source).split())


@pytest.hookimpl(tryfirst=True)
def pytest_collection_modifyitems(config: pytest.Config, items: list[pytest.Item]) -> None:
    """Before `-k`, so that a part of the suite can be run as well."""
    patterns = {name: entry for entry in EXPECTED["not_in_profile"] for name in entry["tests"]}
    differs = {name: entry for entry in EXPECTED["differs"] for name in entry["tests"]}
    unused = set(patterns) | set(differs)
    kept, left_out = [], []
    for item in items:
        matches = [name for name in patterns if fnmatchcase(item.name, name.replace("[", "[[]"))]
        unused.difference_update(matches)
        if matches:
            left_out.append(item)
            continue
        kept.append(item)
        if item.name in differs:
            unused.discard(item.name)
            item.stash[DIFFERENCE] = (differs[item.name]["reason"], compact(differs[item.name]["tests"][item.name]))
    if unused:
        raise pytest.UsageError(f"expected-results.json names tests the suite does not have: {sorted(unused)}")
    if len(kept) != EXPECTED["suite"]["tests_run"]:
        raise pytest.UsageError(f"{len(kept)} tests to run, expected {EXPECTED['suite']['tests_run']}")
    config.hook.pytest_deselected(items=left_out)
    items[:] = kept


@pytest.hookimpl(wrapper=True)
def pytest_runtest_makereport(item: pytest.Item, call: pytest.CallInfo[None]) -> object:
    report = yield
    difference = item.stash.get(DIFFERENCE, None)
    if difference is None or call.when != "call":
        return report
    reason, expected = difference
    if call.excinfo is None:
        report.outcome = "failed"
        report.longrepr = f"passed, but expected-results.json says it differs: {reason}"
        return report
    failed_at = [compact(entry.statement) for entry in call.excinfo.traceback if entry.path == item.path]
    if call.excinfo.errisinstance(AssertionError) and failed_at and failed_at[-1] == expected:
        report.outcome = "skipped"
        report.wasxfail = reason
    return report
