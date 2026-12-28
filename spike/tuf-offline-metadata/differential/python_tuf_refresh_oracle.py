#!/usr/bin/env python3
"""Runs the refresh scenarios through ngclient.Updater, the full client of python-tuf.

Unlike python_tuf_oracle.py this keeps a metadata directory from one refresh to the next,
so it shows what the Updater stores when a refresh fails. The repository is a dictionary;
nothing uses the network.
"""
import argparse
import base64
import json
import tempfile
from collections.abc import Iterator
from datetime import datetime
from pathlib import Path

import tuf
from tuf.api.exceptions import DownloadError, DownloadHTTPError, RepositoryError
from tuf.ngclient import FetcherInterface, Updater

BASE = "https://repository.test/metadata/"


class DictionaryFetcher(FetcherInterface):
    """Serves the files of one repository state; everything else is a 404."""

    def __init__(self, files: dict) -> None:
        super().__init__()
        self._files = files

    def _fetch(self, url: str) -> Iterator[bytes]:
        encoded = self._files.get(url.removeprefix(BASE))
        if encoded is None:
            raise DownloadHTTPError(f"not found: {url}", 404)
        yield base64.b64decode(encoded, validate=True)


def stored_versions(directory: Path) -> dict:
    versions = {}
    for role in ("root", "timestamp", "snapshot", "targets"):
        path = directory / f"{role}.json"
        versions[role] = (
            json.loads(path.read_bytes())["signed"]["version"] if path.exists() else None
        )
    return versions


def refresh(directory: Path, root: bytes, files: dict, now: datetime) -> dict:
    try:
        updater = Updater(str(directory), BASE, fetcher=DictionaryFetcher(files), bootstrap=root)
        # The Updater has no parameter for the time of the refresh.
        updater._trusted_set.reference_time = now
        updater.refresh()
        error = None
    except Exception as exc:  # The class decides below whether this is a verdict.
        # As in python_tuf_oracle.py: only python-tuf's own verdicts about the metadata or
        # the download count, never a fault of this script.
        verdict = isinstance(exc, (RepositoryError, DownloadError))
        error = {
            "name": type(exc).__name__,
            "category": "repository" if verdict else "oracle-fault",
            "message": str(exc),
        }
    return {
        "decision": "accept" if error is None else "reject",
        "error": error,
        "versions": stored_versions(directory),
    }


def timestamp(text: str) -> datetime:
    return datetime.fromisoformat(text.replace("Z", "+00:00"))


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("corpus")
    parser.add_argument("output")
    args = parser.parse_args()

    corpus = json.loads(Path(args.corpus).read_text(encoding="utf-8"))
    root = base64.b64decode(corpus["trusted_root_b64"], validate=True)
    results = []
    for scenario in corpus["scenarios"]:
        with tempfile.TemporaryDirectory() as directory:
            steps = [
                refresh(Path(directory), root, step["mirror"], timestamp(step.get("now", corpus["now"])))
                for step in scenario["steps"]
            ]
        results.append({"name": scenario["name"], "steps": steps})

    payload = {"oracle": "python-tuf Updater", "version": tuf.__version__, "results": results}
    Path(args.output).write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
