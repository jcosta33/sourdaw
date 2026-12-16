"""Synchronize existing Sourdaw project cards. The default is a read-only preview."""

import argparse
from dataclasses import dataclass
import json
import subprocess
import sys
import time

BOARDS = {2: "PVT_kwHOAIj_Xs4Bg8hm", 3: "PVT_kwHOAIj_Xs4Bg8hn", 4: "PVT_kwHOAIj_Xs4Bg8hp"}
STATES = {"status:active": "In progress", "status:ready": "Ready",
          "status:tracking": "Tracking", "status:needs-evidence": "Needs evidence"}
KINDS = {"maintenance": "Chore", "test-gap": "Test gap",
         "documentation": "Documentation", "security": "Security"}
ISSUE = """id number state updatedAt milestone{title} labels(first:50){totalCount nodes{name}}
 projectItems(first:20){totalCount nodes{id isArchived project{id number}
 fieldValues(first:40){totalCount nodes{... on ProjectV2ItemFieldSingleSelectValue{
 name field{... on ProjectV2SingleSelectField{name}}}}}}}"""
REPO = 'repository(owner:"jcosta33",name:"sourdaw")'


def api(query, **variables):
    command = ["gh", "api", "graphql", "-f", "query=" + query]
    for name, value in variables.items():
        flag = "-F" if isinstance(value, int) else "-f"
        command.extend([flag, f"{name}={value}"])
    response = json.loads(subprocess.check_output(command, timeout=90))
    if response.get("errors"):
        raise RuntimeError("GitHub returned partial results")
    return response["data"]


def complete(connection):
    nodes = connection["nodes"]
    if connection["totalCount"] != len(nodes) or None in nodes:
        raise ValueError("incomplete metadata")
    return nodes


def schema():
    fields = """projectV2(number:%d){
        id fields(first:60){totalCount nodes{
            ... on ProjectV2SingleSelectField{id name options{id name}}
        }}
    }"""
    boards = " ".join(f"p{number}:" + fields % number for number in BOARDS)
    data = api('query {viewer{id} user(login:"jcosta33"){' + boards + '}}')
    if data["viewer"]["id"] != "MDQ6VXNlcjg5NzgyNzA=":
        raise RuntimeError("Unexpected GitHub operator")
    options = {}
    for number, expected_id in BOARDS.items():
        board = data["user"][f"p{number}"]
        if board["id"] != expected_id:
            raise RuntimeError("Unexpected project identity")
        for field in complete(board["fields"]):
            if field.get("name") not in ("Area", "Kind", "Priority", "Status"):
                continue
            for choice in field["options"]:
                key = (number, field["name"], choice["name"])
                if key in options:
                    raise RuntimeError("Duplicate field option")
                options[key] = (field["id"], choice["id"])
    return options


def inventory():
    query = "query($cursor:String){" + REPO + """{
        issues(first:50, states:OPEN, orderBy:{field:CREATED_AT,direction:ASC}, after:$cursor){
            totalCount pageInfo{hasNextPage endCursor} nodes{""" + ISSUE + "}}}}"
    variables = {}
    issues = {}
    while True:
        page = api(query, **variables)["repository"]["issues"]
        for issue in page["nodes"]:
            if issue["number"] in issues:
                raise RuntimeError("Issue list shifted during pagination")
            issues[issue["number"]] = issue
        if not page["pageInfo"]["hasNextPage"]:
            if len(issues) != page["totalCount"]:
                raise RuntimeError("Incomplete issue inventory")
            return issues
        variables["cursor"] = page["pageInfo"]["endCursor"]


def read(number):
    query = "query($n:Int!){" + REPO + "{issueOrPullRequest(number:$n){__typename ... on Issue{" + ISSUE + "}}}}"
    item = api(query, n=number)["repository"]["issueOrPullRequest"]
    if not item:
        raise ValueError(f"Missing issue or pull request #{number}")
    if item["__typename"] == "PullRequest":
        return None
    if item["__typename"] != "Issue" or item["state"] not in ("OPEN", "CLOSED"):
        raise ValueError(f"Unexpected response for issue #{number}")
    return item


def event_issue(number):
    for delay in (0, 5, 20):
        if delay:
            time.sleep(delay)
        issue = read(number)
        if issue is None or issue["state"] != "OPEN":
            return {}
        if issue["projectItems"]["totalCount"]:
            break
    return {number: issue}


def only(values, reason):
    if len(values) != 1:
        raise ValueError(reason)
    return values[0]


def issue_kind(board, labels):
    if ("project:features" in labels and board != 3) or {"bug", "enhancement"} <= labels:
        raise ValueError("conflicting routing labels")
    # An epic may carry a descriptive label for the work it groups.
    if "epic" in labels:
        return "Epic"
    special = [KINDS[label] for label in labels if label in KINDS]
    if special:
        return only(special, "multiple specialized kinds")
    if board == 4 and labels & {"enhancement", "bug"}:
        return "Chore"
    if board == 2 and "bug" in labels:
        return "Bug"
    if board == 3 and "enhancement" in labels:
        return "Enhancement"
    raise ValueError("missing or conflicting kind")


def desired_fields(issue, board):
    labels = {label["name"] for label in complete(issue["labels"])}
    status = only([s for s in labels if s.startswith("status:")], "ambiguous status")
    priority = only([s for s in labels if s.startswith("priority:")], "ambiguous priority")
    priority = priority.removeprefix("priority:")
    if status not in STATES or not issue["milestone"] or priority not in ("P0", "P1", "P2", "P3"):
        raise ValueError("unknown label or missing milestone")
    return {
        "Area": issue["milestone"]["title"],
        "Kind": issue_kind(board, labels),
        "Priority": priority,
        "Status": STATES[status],
    }


@dataclass
class Card:
    issue_id: str
    updated: str
    board: int
    item_id: str
    desired: dict
    current: dict

    def differences(self):
        return {k: v for k, v in self.desired.items() if self.current.get(k) != v}


def plan(issue, options):
    if not issue or issue["state"] != "OPEN":
        raise ValueError("issue closed or inaccessible")
    item = only(complete(issue["projectItems"]), "missing, delayed or multiple memberships")
    board = item["project"]["number"]
    if item["isArchived"] or item["project"]["id"] != BOARDS.get(board):
        raise ValueError("archived or unexpected project")
    desired = desired_fields(issue, board)
    if any((board, name, value) not in options for name, value in desired.items()):
        raise ValueError("missing project option")
    current = {}
    for selection in complete(item["fieldValues"]):
        if not selection.get("field"):
            continue
        name = selection["field"]["name"]
        if name in current:
            raise ValueError("duplicate selection")
        current[name] = selection["name"]
    if current.get("Status") in {"In progress", "Done"} and current["Status"] != desired["Status"]:
        raise ValueError("preserve active claim or done status for review")
    return Card(issue["id"], issue["updatedAt"], board, item["id"], desired, current)


def write(board, item, field, option):
    mutation = """mutation($project:ID!,$item:ID!,$field:ID!,$option:String!){
        updateProjectV2ItemFieldValue(input:{projectId:$project,itemId:$item,fieldId:$field,
        value:{singleSelectOptionId:$option}}){projectV2Item{id}}
    }"""
    result = api(mutation, project=BOARDS[board], item=item, field=field, option=option)
    if result["updateProjectV2ItemFieldValue"]["projectV2Item"]["id"] != item:
        raise RuntimeError("Unexpected project item in response")


def restore_racing_claim(number, expected, observed, options, fetch, change):
    # Only compensate our own stale Status on the same card. Never propagate a
    # stale claim to a replacement item or undo a subsequent manual change.
    if (observed.issue_id, observed.board, observed.item_id) != (
        expected.issue_id, expected.board, expected.item_id
    ):
        return
    if observed.desired["Status"] != "In progress":
        return
    if observed.current.get("Status") != expected.current["Status"]:
        return
    if plan(fetch(number), options) != observed:
        return
    field, option = options[observed.board, "Status", "In progress"]
    change(observed.board, observed.item_id, field, option)
    observed.current["Status"] = "In progress"
    if plan(fetch(number), options) != observed:
        raise ValueError("active claim restoration could not be verified")
    raise ValueError("restored concurrent active claim, recheck remaining fields")


def reconcile(issue, options, fetch=read, change=write):
    number = issue["number"]
    expected = plan(issue, options)
    changes = expected.differences()
    # GitHub has no conditional write for a single select. Stop on either side
    # of a concurrent change and leave the new state for the next sweep.
    for field, value in changes.items():
        if plan(fetch(number), options) != expected:
            raise ValueError("concurrent change before write")
        change(expected.board, expected.item_id, *options[expected.board, field, value])
        expected.current[field] = value
        observed = plan(fetch(number), options)
        if observed != expected:
            if field == "Status" and value != "In progress":
                restore_racing_claim(number, expected, observed, options, fetch, change)
            raise ValueError("changed during write or readback mismatch")
    return len(changes)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--issue", type=int)
    args = parser.parse_args()
    options = schema()
    issues = inventory() if args.issue is None else event_issue(args.issue)
    corrections = []
    held = {}
    for number, issue in issues.items():
        try:
            changes = plan(issue, options).differences()
            if changes:
                corrections.append(issue)
                print(f"#{number}", json.dumps(changes, sort_keys=True))
        except ValueError as error:
            held[number] = str(error)
    print(f"Scanned {len(issues)} open issues, {len(corrections)} need updates", flush=True)
    if args.apply:
        for issue in corrections:
            number = issue["number"]
            try:
                count = reconcile(issue, options)
                print(f"#{number} verified {count} field changes", flush=True)
            except ValueError as error:
                held[number] = str(error)
    for number, reason in held.items():
        print(f"::warning::Issue #{number} held for triage — {reason}")
    return 2 if held else 0


if __name__ == "__main__":
    sys.exit(main())
