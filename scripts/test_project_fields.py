from copy import deepcopy
import unittest
from unittest.mock import patch

import project_fields as r


def connection(*values):
    return dict(totalCount=len(values), nodes=list(values))


def labels(*names):
    return connection(*(dict(name=name) for name in names))


def fixture(board=2):
    item = dict(
        id="item", isArchived=False, project=dict(id=r.BOARDS[board], number=board),
        fieldValues=connection(dict(name="Ready", field=dict(name="Status"))),
    )
    return dict(
        number=1, id="issue", state="OPEN", updatedAt="now",
        milestone=dict(title="Audio fidelity"),
        labels=labels("status:ready", "priority:P2", "bug" if board == 2 else "enhancement"),
        projectItems=connection(item),
    )


class Checks(unittest.TestCase):
    def setUp(self):
        choices = {
            "Status": ["Ready", "In progress", "Tracking"],
            "Kind": ["Test gap", "Bug", "Enhancement", "Epic", "Chore"],
            "Priority": ["P1", "P2"],
            "Area": ["Audio fidelity", "Reliability & security"],
        }
        self.options = {
            (board, field, value): (field, value)
            for board in r.BOARDS for field, values in choices.items() for value in values
        }
        self.live = fixture()
        self.writes = []

    def save(self, board, item, field, value):
        card = self.live["projectItems"]["nodes"][0]
        self.assertEqual(item, card["id"])
        self.assertEqual(board, card["project"]["number"])
        self.writes.append((field, value))
        fields = card["fieldValues"]
        others = [x for x in fields["nodes"] if x["field"]["name"] != field]
        fields.update(connection(*others, dict(name=value, field=dict(name=field))))

    def apply(self):
        return r.reconcile(deepcopy(self.live), self.options, lambda n: deepcopy(self.live), self.save)

    def assert_no_writes_on_repeat(self):
        before = list(self.writes)
        self.assertEqual(self.apply(), 0)
        self.assertEqual(self.writes, before)

    def test_routes_and_repeat(self):
        for board, kind in [(2, "Bug"), (3, "Enhancement"), (4, "Chore")]:
            self.live = fixture(board)
            self.assertEqual(self.apply(), 3)
            self.assertIn(("Kind", kind), self.writes)
            self.assert_no_writes_on_repeat()

    def test_reclassified(self):
        self.apply()
        self.live["milestone"]["title"] = "Reliability & security"
        self.live["labels"] = labels("priority:P1", "status:active", "bug", "test-gap")
        self.assertEqual(self.apply(), 4)
        self.assert_no_writes_on_repeat()
        self.assertIn(("Kind", "Test gap"), self.writes)

    def test_delayed_or_duplicate(self):
        original = self.live["projectItems"]
        item = original["nodes"][0]
        for cards in [connection(), connection(item, item), dict(nodes=[item], totalCount=2)]:
            self.live["projectItems"] = cards
            with self.assertRaises(ValueError):
                self.apply()
        self.assertEqual(self.writes, [])
        self.live["projectItems"] = original
        self.assertEqual(self.apply(), 3)

    def test_claim_race(self):
        snapshot = deepcopy(self.live)
        self.live["labels"]["nodes"][0]["name"] = "status:active"
        with self.assertRaises(ValueError):
            r.reconcile(snapshot, self.options, lambda n: self.live, self.save)
        self.assertEqual(self.writes, [])

    def test_changed_while_writing(self):
        def change(*args):
            self.save(*args)
            self.live["labels"]["nodes"][0]["name"] = "status:active"

        with self.assertRaises(ValueError):
            r.reconcile(deepcopy(self.live), self.options, lambda n: self.live, change)
        self.assertEqual(self.writes, [("Area", "Audio fidelity")])

    def test_in_progress(self):
        self.live["projectItems"]["nodes"][0]["fieldValues"]["nodes"][0]["name"] = "In progress"
        with self.assertRaises(ValueError):
            self.apply()
        self.assertEqual(self.writes, [])

    def test_conflict(self):
        for values in [
            labels("priority:P1", "priority:P2", "status:active", "bug"),
            labels("status:active", "bug"),
            labels("priority:P1", "status:ready", "bug", "enhancement"),
            labels("priority:P1", "status:ready", "maintenance", "test-gap"),
        ]:
            self.live["labels"] = values
            with self.assertRaises(ValueError):
                self.apply()
        self.assertEqual(self.writes, [])

    def test_preserves_extra(self):
        extra = dict(name="A", field=dict(name="Unrelated"))
        card = self.live["projectItems"]["nodes"][0]
        card["fieldValues"] = connection(extra)
        self.assertEqual(self.apply(), 4)
        self.assertIn(extra, card["fieldValues"]["nodes"])
        self.assert_no_writes_on_repeat()

    def test_missing_readback_on_only_write(self):
        self.apply()
        self.live["milestone"]["title"] = "Reliability & security"
        with self.assertRaisesRegex(ValueError, "readback mismatch"):
            r.reconcile(self.live, self.options, lambda n: self.live, lambda *args: None)

    def test_claim_between_status_check_and_write(self):
        self.apply()
        self.live["labels"]["nodes"][0]["name"] = "status:tracking"

        def race(board, item, field, value):
            if value == "Tracking":
                self.live["labels"]["nodes"][0]["name"] = "status:active"
                self.save(board, item, field, "In progress")
            self.save(board, item, field, value)

        with self.assertRaisesRegex(ValueError, "restored concurrent active claim"):
            r.reconcile(deepcopy(self.live), self.options, lambda n: deepcopy(self.live), race)
        self.assertEqual(self.writes[-2:], [("Status", "Tracking"), ("Status", "In progress")])
        self.assert_no_writes_on_repeat()

    def test_only_project_item_id_changes(self):
        self.apply()
        self.live["milestone"]["title"] = "Reliability & security"
        original = deepcopy(self.live)
        self.live["projectItems"]["nodes"][0]["id"] = "successor"
        before = list(self.writes)
        with self.assertRaisesRegex(ValueError, "concurrent change before write"):
            r.reconcile(original, self.options, lambda n: deepcopy(self.live), self.save)
        self.assertEqual(self.writes, before)

        def replace(*args):
            self.save(*args)
            self.live["projectItems"]["nodes"][0]["id"] = "next"

        with self.assertRaisesRegex(ValueError, "readback mismatch"):
            r.reconcile(deepcopy(self.live), self.options, lambda n: deepcopy(self.live), replace)
        self.assertEqual(self.writes, before + [("Area", "Reliability & security")])
        self.assert_no_writes_on_repeat()

    def test_changed_membership_after_write(self):
        self.apply()
        self.live["labels"]["nodes"][0]["name"] = "status:tracking"

        def replace(*args):
            self.save(*args)
            self.live["labels"]["nodes"][0]["name"] = "status:active"
            self.live["projectItems"]["nodes"][0]["id"] = "successor"

        with self.assertRaisesRegex(ValueError, "readback mismatch"):
            r.reconcile(deepcopy(self.live), self.options, lambda n: deepcopy(self.live), replace)
        self.assertEqual(self.writes[-1], ("Status", "Tracking"))
        self.assertEqual(self.apply(), 1)
        self.assertEqual(self.writes[-1], ("Status", "In progress"))
        self.assert_no_writes_on_repeat()

    def test_epic_with_descriptive_label(self):
        for board, label in [(3, "documentation"), (4, "maintenance")]:
            self.live = fixture(board)
            self.live["labels"] = labels("priority:P2", "status:tracking", "epic", label)
            self.assertEqual(self.apply(), 4)
            self.assertEqual(self.writes[-3:], [("Kind", "Epic"), ("Priority", "P2"), ("Status", "Tracking")])

    def test_pull_request_event_never_plans_or_writes(self):
        response = {"repository": {"issueOrPullRequest": {"__typename": "PullRequest"}}}
        with patch.object(r, "api", return_value=response) as api, \
                patch.object(r, "schema", return_value=self.options), \
                patch.object(r, "write") as write, patch.object(r, "plan") as plan, \
                patch("sys.argv", ["project_fields.py", "--issue", "8334", "--apply"]):
            self.assertEqual(r.main(), 0)
            api.assert_called_once()
            query = api.call_args.args[0]
            self.assertIn("issueOrPullRequest(number:$n)", query)
            self.assertIn("__typename", query)
            self.assertIn("... on Issue{", query)
            self.assertEqual(api.call_args.kwargs, {"n": 8334})
            plan.assert_not_called()
            write.assert_not_called()

    def test_issue_event_reads_metadata_and_rejects_incomplete_results(self):
        issue = dict(self.live, __typename="Issue")
        with patch.object(r, "api", return_value={"repository": {"issueOrPullRequest": issue}}):
            self.assertEqual(r.event_issue(1), {1: issue})
        for item in (None, {}, {"__typename": "Unknown"}, {"__typename": "Issue"}):
            with self.subTest(item=item), patch.object(r, "api", return_value={"repository": {"issueOrPullRequest": item}}):
                with self.assertRaises((ValueError, KeyError)):
                    r.event_issue(1)
        with patch.object(r, "api", side_effect=RuntimeError("access denied")):
            with self.assertRaisesRegex(RuntimeError, "access denied"):
                r.event_issue(1)

    def test_delayed_event_and_closed_issue(self):
        delayed = deepcopy(self.live)
        delayed["projectItems"] = connection()
        with patch.object(r, "read", side_effect=[delayed, self.live]), patch.object(r.time, "sleep"):
            self.assertEqual(r.event_issue(1), {1: self.live})
        with patch.object(r, "read", return_value=None):
            self.assertEqual(r.event_issue(1), {})
        with patch.object(r, "read", return_value={"state": "CLOSED"}):
            self.assertEqual(r.event_issue(1), {})

    def test_epic_and_missing_metadata(self):
        self.live = fixture(3)
        self.live["labels"]["nodes"][2]["name"] = "epic"
        self.apply()
        self.assertIn(("Kind", "Epic"), self.writes)
        self.live["milestone"] = None
        with self.assertRaises(ValueError):
            self.apply()

    def test_archived_or_foreign_project(self):
        card = self.live["projectItems"]["nodes"][0]
        card["isArchived"] = True
        with self.assertRaises(ValueError):
            self.apply()
        card["isArchived"] = False
        card["project"]["id"] = "other"
        with self.assertRaises(ValueError):
            self.apply()
        self.assertEqual(self.writes, [])

    def test_pagination_shift(self):
        page = {"nodes": [self.live], "pageInfo": {"hasNextPage": True, "endCursor": "a"}}
        with patch.object(r, "api", return_value={"repository": {"issues": page}}):
            with self.assertRaisesRegex(RuntimeError, "shifted"):
                r.inventory()

    def test_default_preview_never_mutates(self):
        with patch.object(r, "schema", return_value=self.options), \
                patch.object(r, "inventory", return_value={1: self.live}), \
                patch.object(r, "reconcile") as update, patch("sys.argv", ["project_fields.py"]):
            self.assertEqual(r.main(), 0)
            update.assert_not_called()


if __name__ == "__main__":
    unittest.main(verbosity=2)
