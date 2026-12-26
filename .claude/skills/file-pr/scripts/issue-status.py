#!/usr/bin/env python3
import argparse
import json
import re
import subprocess
import sys


def issue_number(raw):
    if not re.fullmatch(r"[1-9][0-9]{0,9}", raw) or int(raw) > 2_147_483_647:
        raise argparse.ArgumentTypeError("expected a positive GitHub issue number")
    return int(raw)


def valid_issue(row, number):
    return (isinstance(row, dict) and row.get("number") == number and row.get("state") in ("OPEN", "CLOSED")
            and isinstance(row.get("updatedAt"), str))


def issue_specific_failure(data, aliases):
    try:
        repository = data["data"]["repository"]
        errors = data["errors"]
        missing_paths = [["repository", alias] for alias in aliases if repository[alias] is None]
        # A readable sibling and issue-scoped errors distinguish a partial batch from an access failure.
        return (any(valid_issue(repository[alias], int(alias[1:])) for alias in aliases) and bool(errors)
                and all(error["type"] == "NOT_FOUND" and error["path"] in missing_paths for error in errors))
    except (KeyError, TypeError):
        return False


def main():
    parser = argparse.ArgumentParser(description="Read fresh status metadata for up to 25 GitHub issues in one request.")
    parser.add_argument("--repo", required=True, metavar="OWNER/REPO")
    parser.add_argument("issues", nargs="+", type=issue_number, metavar="ISSUE")
    args = parser.parse_args()
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", args.repo, re.ASCII) or len(args.issues) > 25:
        parser.error("pass --repo OWNER/REPO and at most 25 issue numbers")
    owner, repo = args.repo.split("/")
    aliases = [f"i{number}" for number in dict.fromkeys(args.issues)]
    fields = " ".join(f"{alias}: issue(number:{alias[1:]}) {{ number state updatedAt }}" for alias in aliases)
    query = "query($owner: String!, $repo: String!) { repository(owner: $owner, name: $repo) { " + fields + " } }"
    try:
        result = subprocess.run(
            ["gh", "api", "graphql", "-f", f"query={query}", "-f", f"owner={owner}", "-f", f"repo={repo}"],
            capture_output=True, text=True, timeout=30,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        parser.exit(1, f"issue-status: GitHub request failed: {error}\n")
    try:
        data = json.loads(result.stdout)
    except json.JSONDecodeError:
        data = None
    if issue_specific_failure(data, aliases):
        parser.exit(3, "issue-status: GitHub could not read every issue in the batch; no partial results were emitted\n")
    if result.returncode:
        parser.exit(1, f"issue-status: {result.stderr.strip() or 'GitHub request failed'}\n")
    try:
        if data.get("errors"):
            raise ValueError
        rows = [data["data"]["repository"][f"i{number}"] for number in args.issues]
        if not all(valid_issue(row, number) for number, row in zip(args.issues, rows)):
            raise ValueError
    except (AttributeError, KeyError, TypeError, ValueError):
        parser.exit(1, "issue-status: incomplete GitHub response; no status was inferred\n")
    print(json.dumps([{key: row[key] for key in ("number", "state", "updatedAt")} for row in rows]))


if __name__ == "__main__":
    sys.exit(main())
