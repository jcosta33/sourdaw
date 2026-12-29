import { LaneSafetyRefusal } from '../laneOperationProbe.ts';

import type { FailedRemovalOwnershipPort } from '../laneRemovalOwnership.ts';
import type { IssueComment, PullRequestStateEvent, ReplacementPullRequest } from '../supersessionReceipt.ts';

export type Worktree = {
    path: string;
    head: string;
    branch?: string;
    bare: boolean;
    detached: boolean;
    locked: boolean;
    lockReason?: string;
    prunable: boolean;
};

export type PullRequest = {
    number: number;
    state: string;
    isDraft: boolean;
    headRefName: string;
    headRefOid: string;
    headRepository: string | null;
    baseRefName: string | null;
    mergedAt: string | null;
};

export type LaneRemovalPort = {
    fetch: () => void;
    repository: () => string;
    currentDirectory: () => string;
    worktrees: () => Worktree[];
    active: (path: string) => boolean;
    processAlive: (pid: number) => boolean;
    dirty: (path: string, head: string) => boolean;
    ignored: (path: string) => string[];
    operation: (path: string) => string | undefined;
    administrationDirectory?: (path: string) => string;
    remoteHead: (branch: string) => string | undefined;
    pullRequests: (branch: string) => PullRequest[];
    commitPullRequests?: (head: string) => PullRequest[];
    comments: (number: number) => IssueComment[];
    stateEvents: (number: number) => PullRequestStateEvent[];
    replacement: (number: number) => ReplacementPullRequest;
    lock: (path: string, reason?: string) => void;
    unlock: (path: string) => void;
    remove: (path: string) => void;
    clearGuardFailure: (laneName: string) => void;
    ownership?: FailedRemovalOwnershipPort;
};

export type ShellCaptureOptions = {
    preserveStdout?: true;
    processClock?: 'utc';
    unmatchedProcesses?: 'allowed';
    onInspectorPid?: (pid: number) => void;
};

export type ShellRunner = {
    capture: (command: string, args: string[], options?: ShellCaptureOptions) => string;
    run: (command: string, args: string[]) => void;
};

export type LaneStrandPort = LaneRemovalPort & {
    readReceipt: (laneName: string) => string | undefined;
    writeReceipt: (laneName: string, body: string) => void;
    readRef: (ref: string) => string | undefined;
    createRef: (ref: string, head: string) => void;
    deleteBranch: (branch: string) => void;
    log: (message: string) => void;
};

export type StrandArgs = { target: string; reason: string };

export function fail(message: string): never {
    throw new Error(message);
}

export function refuse(message: string): never {
    throw new LaneSafetyRefusal(message);
}
