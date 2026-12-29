import { parseJson } from '../githubAppIdentity.ts';
import { fail } from '../prContract.ts';

import { type ShellRunner } from './contracts.ts';

type BranchRulesetRule = {
    type: string;
    parameters?: {
        required_status_checks?: Array<{ context: string }>;
    };
};

/**
 * A live read of the rule GitHub itself merges against, as opposed to `readGateRequiredCheckNames`,
 * which derives a name from the pinned workflow for the required-CI path's own, unrelated purpose.
 * This one exists only to name what a `BLOCKED` head is waiting on, and the caller's own "found
 * nothing" outcome — every required check already succeeded, so the block is something else — is
 * only true when the ruleset itself explicitly says so. A missing or malformed
 * `required_status_checks` rule has not said that; it is a failed read, and must land in the caller's
 * could-not-be-listed branch rather than being mistaken for an explicit, empty requirement.
 *
 * `rules/branches/main` aggregates every ruleset that applies to the branch, not one: more than one
 * can carry its own `required_status_checks` rule, and the merge is blocked on the union of what any
 * of them require. Keeping only the first, as `find` would, silently drops a second rule's contexts —
 * and dropping only the rules that failed to parse, keeping the rest, has the same failure shape:
 * the union comes back short of one rule's contexts and reads as complete. The union is trustworthy
 * only when every matching rule parsed, so one unparsed rule fails the whole read.
 */
export function readRequiredStatusCheckContexts(repository: string, shell: ShellRunner): string[] {
    const rules = parseJson<BranchRulesetRule[]>(
        shell.capture('gh', ['api', `repos/${repository}/rules/branches/main`]),
        `branch ruleset for ${repository}`
    );
    const requiredStatusCheckRules = rules.filter((rule) => rule.type === 'required_status_checks');
    if (requiredStatusCheckRules.length === 0) {
        fail(`branch ruleset for ${repository} carries no required_status_checks rule with a parameters array`);
    }
    const requiredStatusCheckArrays = requiredStatusCheckRules
        .map((rule) => rule.parameters?.required_status_checks)
        .filter((contexts): contexts is Array<{ context: string }> => contexts !== undefined);
    if (requiredStatusCheckArrays.length !== requiredStatusCheckRules.length) {
        fail(`branch ruleset for ${repository} carries a required_status_checks rule with no parameters array`);
    }
    return [...new Set(requiredStatusCheckArrays.flat().map((check) => check.context))];
}
