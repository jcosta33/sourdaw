#!/usr/bin/env node

import { fileURLToPath } from 'node:url';

import { runLaneRemovalCli } from './lane-removal/cli.ts';

export type { IssueComment, PullRequestStateEvent, ReplacementPullRequest } from './supersessionReceipt.ts';

export {
    LaneSafetyRefusal,
    isExpectedReviewLaneName,
    isValidLaneIdentity,
    sameLaneIdentity,
} from './laneOperationProbe.ts';

export type { AbsentLaneAdministration, DirectoryStat, LaneIdentity } from './laneOperationProbe.ts';

export type {
    LaneRemovalPort,
    LaneStrandPort,
    PullRequest,
    ShellCaptureOptions,
    ShellRunner,
    StrandArgs,
    Worktree,
} from './lane-removal/contracts.ts';

export { disposableIgnored, listIgnored } from './lane-removal/disposable.ts';
export { laneIdentity } from './lane-removal/identity.ts';
export { removeLane } from './lane-removal/removal.ts';
export { capture, shellPort } from './lane-removal/shell.ts';
export { STRAND_RECEIPTS_DIR, STRAND_USAGE, parseStrandArgs, strandLane, strandRef } from './lane-removal/strand.ts';
export {
    inside,
    isExpectedReviewLanePath,
    parseReviewLanePrNumber,
    parseWorktrees,
    resolveLaneTarget,
} from './lane-removal/targets.ts';

function main(): number {
    return runLaneRemovalCli(process.argv.slice(2), fileURLToPath(import.meta.url));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    process.exit(main());
}
