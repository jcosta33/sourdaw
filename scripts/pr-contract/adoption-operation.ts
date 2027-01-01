import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

import { assertAdoptedPullRequest } from './adoption-ownership.ts';
import { isLaneBranch } from './lane-contract.ts';
import { assertIssueNumber } from './pull-request-body.ts';
import { fail } from './shared.ts';

import type { AdoptedPullRequest, LaneAdoption } from './adoption-record.ts';

export type AdoptionWorktree = { path: string; branch: string; head: string; lock: string };
export type AdoptionPort = {
    repository: string;
    authorId: string;
    lockReason: string;
    primaryRoot: string;
    sourceCommit: string;
    observe: (pr: number) => AdoptedPullRequest;
    receipt: (branch: string) => LaneAdoption | undefined;
    save: (record: LaneAdoption) => void;
    assertSafe: (branch: string) => void;
    branch: (branch: string) => string;
    birth: (record: LaneAdoption) => boolean;
    pathExists: (path: string) => boolean;
    worktrees: () => AdoptionWorktree[];
    reserve: (record: LaneAdoption) => void;
    add: (record: LaneAdoption) => void;
    assertCheckout: (record: LaneAdoption) => void;
    clean: (path: string) => boolean;
    identity: (path: string) => boolean;
    stamp: (path: string) => void;
    model: (branch: string) => string;
    saveModel: (branch: string, model: string) => void;
    now: () => string;
    nonce: () => string;
    log: (message: string) => void;
};

function assertAdoptionOwnership(record: LaneAdoption, port: AdoptionPort): AdoptionWorktree | undefined {
    const matches = port
        .worktrees()
        .filter((tree) => tree.branch === record.pullRequest.branch || tree.path === record.lanePath);
    if (matches.length > 1) {
        fail('adoption collides with another worktree');
    }
    const tree = matches[0];
    if (
        tree !== undefined &&
        (tree.path !== record.lanePath ||
            tree.branch !== record.pullRequest.branch ||
            tree.head !== record.pullRequest.head ||
            tree.lock !== port.lockReason ||
            !port.birth(record))
    ) {
        fail('adoption worktree is foreign or changed; preserve its evidence');
    }
    return tree;
}

function beginAdoption(
    pr: number,
    expectedHead: string,
    model: string,
    port: AdoptionPort
): {
    observed: AdoptedPullRequest;
    lanePath: string;
    record: LaneAdoption;
    existing: LaneAdoption | undefined;
} {
    const observed = port.observe(pr);
    if (
        observed.number !== pr ||
        observed.repository !== port.repository ||
        observed.authorId !== port.authorId ||
        !isLaneBranch(observed.branch)
    ) {
        fail('adoption public identity is not the required author-App PR');
    }
    if (observed.head !== expectedHead) {
        fail('adoption expected head differs from the live pull request');
    }
    const lanePath = join(port.primaryRoot, '.agents', 'worktrees', `adopt-${pr}-${expectedHead.slice(0, 12)}`);
    const existing = port.receipt(observed.branch);
    const record: LaneAdoption = existing ?? {
        version: 1,
        kind: 'present-pr-custody',
        pullRequest: observed,
        lanePath,
        model,
        sourceCommit: port.sourceCommit,
        nonce: port.nonce(),
        createdAt: port.now(),
    };
    if (record.lanePath !== lanePath || record.model !== model || record.pullRequest.number !== pr) {
        fail('conflicting present adoption replay');
    }
    assertAdoptedPullRequest(observed, record.pullRequest, expectedHead);
    return { observed, lanePath, record, existing };
}

function assertAdoptionTargetAbsent(branch: string, record: LaneAdoption, lanePath: string, port: AdoptionPort): void {
    if (
        port.branch(branch) !== '' ||
        port.pathExists(lanePath) ||
        assertAdoptionOwnership(record, port) !== undefined
    ) {
        fail('adoption requires an absent local branch, path and worktree');
    }
}

function reserveOrValidateAdoptionBranch(
    branch: string,
    record: LaneAdoption,
    expectedHead: string,
    lanePath: string,
    port: AdoptionPort
): void {
    const branchHead = port.branch(branch);
    if (branchHead === '') {
        if (port.pathExists(lanePath)) {
            fail('adoption destination appeared before branch reservation');
        }
        port.reserve(record);
        return;
    }
    if (branchHead !== expectedHead || !port.birth(record)) {
        fail('adoption local branch is foreign or changed');
    }
}

function addAdoptionWorktree(record: LaneAdoption, lanePath: string, port: AdoptionPort): void {
    if (assertAdoptionOwnership(record, port) !== undefined) {
        return;
    }
    if (port.pathExists(lanePath)) {
        fail('adoption destination exists without its native worktree');
    }
    port.add(record);
}

function assertAdoptionCheckoutPresentAndClean(record: LaneAdoption, lanePath: string, port: AdoptionPort): void {
    if (assertAdoptionOwnership(record, port) === undefined || !port.clean(lanePath)) {
        fail('adoption checkout is incomplete or dirty; preserve the journal');
    }
}

export function adoptPresentPullRequest(pr: number, expectedHead: string, model: string, port: AdoptionPort): string {
    const { observed, lanePath, record, existing } = beginAdoption(pr, expectedHead, model, port);
    let registered = existing !== undefined;
    const assertCurrent = () => {
        port.assertSafe(observed.branch);
        assertAdoptedPullRequest(port.observe(pr), record.pullRequest, expectedHead);
        const retained = port.receipt(observed.branch);
        if (
            (registered && retained === undefined) ||
            (retained !== undefined && JSON.stringify(retained) !== JSON.stringify(record))
        ) {
            fail('present adoption journal changed');
        }
        if (assertAdoptionOwnership(record, port) !== undefined) {
            port.assertCheckout(record);
        }
    };
    assertCurrent();
    if (existing === undefined) {
        assertAdoptionTargetAbsent(observed.branch, record, lanePath, port);
        port.save(record);
        registered = true;
    }
    assertCurrent();
    reserveOrValidateAdoptionBranch(observed.branch, record, expectedHead, lanePath, port);
    assertCurrent();
    addAdoptionWorktree(record, lanePath, port);
    assertCurrent();
    assertAdoptionCheckoutPresentAndClean(record, lanePath, port);
    if (!port.identity(lanePath)) {
        assertCurrent();
        port.stamp(lanePath);
    }
    if (port.model(observed.branch) !== model) {
        assertCurrent();
        port.saveModel(observed.branch, model);
    }
    assertCurrent();
    if (!port.clean(lanePath) || !port.identity(lanePath) || port.model(observed.branch) !== model) {
        fail('adoption final checkout verification failed');
    }
    port.log(`present custody of PR #${pr}; no historical stack association recorded`);
    port.log(lanePath);
    return lanePath;
}

export function adoptionPathExists(path: string): boolean {
    try {
        lstatSync(path);
        return true;
    } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
            return false;
        }
        throw error;
    }
}

export function parseLaneAdoptionArgs(
    args: string[],
    usage: string
): { adoptPr: number; expectedHead: string; model: string } | undefined {
    if (!args.includes('--adopt-pr') && !args.includes('--expected-head')) {
        return undefined;
    }
    const values = new Map<string, string>();
    for (let index = 0; index < args.length; index += 2) {
        const key = args[index];
        const value = args[index + 1];
        if (
            key === undefined ||
            !['--adopt-pr', '--expected-head', '--model'].includes(key) ||
            values.has(key) ||
            value === undefined ||
            value.startsWith('--')
        ) {
            fail(usage);
        }
        values.set(key, value);
    }
    const expectedHead = values.get('--expected-head');
    const model = values.get('--model');
    if (expectedHead === undefined || !/^[0-9a-f]{40}$/.test(expectedHead) || model === undefined) {
        fail(usage);
    }
    return { adoptPr: assertIssueNumber(values.get('--adopt-pr') ?? '', usage), expectedHead, model };
}

export function assertAdoptionParent(path: string): void {
    if (!adoptionPathExists(path)) {
        return;
    }
    if (realpathSync(path) !== path || !lstatSync(path).isDirectory()) {
        fail('adoption parent directory is redirected');
    }
}
