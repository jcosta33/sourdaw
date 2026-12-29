#!/usr/bin/env node

import { lstatSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { cleanupFailureReason, readCleanupStatusState, runCleanup } from './cleanupLanes.ts';
import { readCustomLaneId } from './customLanePath.ts';
import {
    assertTrustedImportClosure,
    AUTHOR_LOCK_REASON,
    githubAuthorizationGitEnv,
    resolvePrimaryRoot,
    spawnCapture,
} from './githubAppIdentity.ts';
import { laneIdentity, parseWorktrees, sameLaneIdentity } from './removeLane.ts';
import { snapshotImportSpecifiers } from './trustedGithubWriteBootstrap.ts';

function quoteStatus(value: string): string {
    const unsafeDisplay = /[\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
    return JSON.stringify(value).replace(unsafeDisplay, (character) => {
        return `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`;
    });
}

function reportCleanupStatus(primaryRoot: string): void {
    const worktrees = parseWorktrees(
        spawnCapture('git', ['worktree', 'list', '--porcelain', '-z'], {
            cwd: primaryRoot,
            env: githubAuthorizationGitEnv(),
            trim: false,
        })
    );
    if (worktrees[0]?.path !== primaryRoot) {
        throw new Error('cleanup status requires the protected primary checkout');
    }
    const { records, backoffUntil } = readCleanupStatusState(primaryRoot);
    const byPath = new Map(worktrees.map((lane) => [lane.path, lane]));
    const now = Date.now();
    for (const record of records) {
        const path = record.identity.path;
        const lane = byPath.get(path);
        let pathKind = 'path unknown';
        let action = 'preserve and ask the lane owner to reconcile custody';
        let inspection = '';
        try {
            const entry = lstatSync(path, { throwIfNoEntry: false });
            if (entry === undefined) {
                pathKind = 'path absent';
                if (lane !== undefined) {
                    action = 'preserve registration and index; ask the lane owner to reconcile custody';
                }
            } else if (!entry.isDirectory() || entry.isSymbolicLink() || realpathSync(path) !== path) {
                pathKind = 'path present, not a canonical directory';
            } else {
                pathKind = 'path present';
                if (
                    record.status !== 'removed' &&
                    lane !== undefined &&
                    !lane.prunable &&
                    (!lane.locked || lane.lockReason === AUTHOR_LOCK_REASON)
                ) {
                    const current = laneIdentity(lane, readCustomLaneId(primaryRoot, path));
                    if (sameLaneIdentity(record.identity, current)) {
                        const deadline = Math.max(record.nextAttemptAt, backoffUntil);
                        if (deadline <= now) {
                            action = 'next native worker run re-proves eligibility';
                        } else {
                            const retry = new Date(deadline);
                            if (Number.isFinite(retry.getTime())) {
                                action = `earliest retry ${retry.toISOString()}; native worker re-proves eligibility`;
                            }
                        }
                    }
                }
            }
        } catch (error) {
            inspection = `; inspection error ${quoteStatus(cleanupFailureReason(error))}`;
        }
        if (record.status === 'removed') {
            action = 'saved record removed; preserve any current path and reconcile custody';
        }
        let registration = 'unregistered';
        if (lane !== undefined) {
            registration = `registered branch ${quoteStatus(lane.branch ?? 'detached')} head ${quoteStatus(lane.head)}`;
        }
        const owner = lane?.lockReason === AUTHOR_LOCK_REASON ? 'Sourdaw author' : 'owner unknown';
        console.log(
            `${record.status} ${quoteStatus(path)}: ${pathKind}; ${registration}; ${owner}; ` +
                `last reason ${quoteStatus(cleanupFailureReason(record.reason))}; ${action}${inspection}`
        );
    }
}

async function main(): Promise<number> {
    const args = process.argv.slice(2);
    const status = args[0] === '--status' && args.length === 1;
    try {
        const primaryRoot = resolvePrimaryRoot();
        if (status) {
            reportCleanupStatus(primaryRoot);
            return 0;
        }
        if (args.length > 0) {
            throw new Error('usage: pnpm lane:cleanup [--status]');
        }
        // `lane:cleanup` refuses unless its whole relative-import closure matches origin/main. The
        // check runs after the module graph is evaluated, so it guards the modules' behaviour, not
        // their import-time side effects.
        assertTrustedImportClosure(fileURLToPath(import.meta.url), primaryRoot, snapshotImportSpecifiers);
        await runCleanup(primaryRoot);
        return 0;
    } catch (error) {
        const reason = cleanupFailureReason(error);
        console.error(status ? quoteStatus(reason) : reason);
        return 1;
    }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    void main().then((code) => {
        process.exitCode = code;
    });
}
