#!/usr/bin/env node

import { lstatSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
    cleanupFailureReason,
    readCleanupStatusState,
    runReconcileCleanupRecord,
    retryQueuedCleanup,
    runCleanup,
    type CleanupRecord,
} from './cleanupLanes.ts';
import { readCustomLaneId } from './customLanePath.ts';
import {
    assertTrustedImportClosure,
    AUTHOR_LOCK_REASON,
    githubAuthorizationGitEnv,
    resolvePrimaryRoot,
    spawnCapture,
} from './githubAppIdentity.ts';
import { laneIdentity, parseWorktrees, sameLaneIdentity, type Worktree } from './removeLane.ts';
import { snapshotImportSpecifiers } from './trusted-github/import-scan.ts';

function quoteStatus(value: string): string {
    const unsafeDisplay = /[\u007F-\u009F\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/g;
    return JSON.stringify(value).replaceAll(unsafeDisplay, (character) => {
        return `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`;
    });
}

type StatusContext = { root: string; backoff: number; now: number };

const PRESERVE_CUSTODY = 'preserve and ask the lane owner to reconcile custody';

function retryAction(record: CleanupRecord, lane: Worktree | undefined, context: StatusContext): string {
    if (record.status === 'removed' || record.status === 'reconciled' || lane === undefined || lane.prunable) {
        return PRESERVE_CUSTODY;
    }
    if (lane.locked && lane.lockReason !== AUTHOR_LOCK_REASON) {
        return PRESERVE_CUSTODY;
    }
    const current = laneIdentity(lane, readCustomLaneId(context.root, record.identity.path));
    if (!sameLaneIdentity(record.identity, current)) {
        return PRESERVE_CUSTODY;
    }
    const deadline = Math.max(record.nextAttemptAt, context.backoff);
    if (deadline <= context.now) {
        return 'next native worker run re-proves eligibility';
    }
    const retry = new Date(deadline);
    if (!Number.isFinite(retry.getTime())) {
        return PRESERVE_CUSTODY;
    }
    return `earliest retry ${retry.toISOString()}; native worker re-proves eligibility`;
}

function inspectStatusPath(record: CleanupRecord, lane: Worktree | undefined, context: StatusContext) {
    const path = record.identity.path;
    let pathKind = 'path unknown';
    try {
        const entry = lstatSync(path, { throwIfNoEntry: false });
        if (entry === undefined) {
            let action = PRESERVE_CUSTODY;
            if (lane !== undefined) {
                action = 'preserve registration and index; ask the lane owner to reconcile custody';
            }
            return { pathKind: 'path absent', action, inspection: '' };
        }
        if (!entry.isDirectory() || entry.isSymbolicLink() || realpathSync(path) !== path) {
            return { pathKind: 'path present, not a canonical directory', action: PRESERVE_CUSTODY, inspection: '' };
        }
        pathKind = 'path present';
        return { pathKind, action: retryAction(record, lane, context), inspection: '' };
    } catch (error) {
        return {
            pathKind,
            action: PRESERVE_CUSTODY,
            inspection: `; inspection error ${quoteStatus(cleanupFailureReason(error))}`,
        };
    }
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
    const context: StatusContext = { root: primaryRoot, backoff: backoffUntil, now: Date.now() };
    for (const record of records) {
        const path = record.identity.path;
        const lane = byPath.get(path);
        const observed = inspectStatusPath(record, lane, context);
        const { pathKind, action: observedAction, inspection } = observed;
        let action = observedAction;
        if (record.status === 'removed') {
            action = 'saved record removed; preserve any current path and reconcile custody';
        } else if (record.status === 'reconciled') {
            action = 'terminal reconciliation retained; preserve any current path and reconcile custody';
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
        const retryQueued = args.length === 1 && args[0] === '--retry-queued';
        const reconcileKey = args[0] === '--reconcile' && args.length === 2 ? args[1] : undefined;
        if (args.length > 0 && !retryQueued && reconcileKey === undefined) {
            throw new Error('usage: pnpm lane:cleanup [--status|--retry-queued|--reconcile <record-key>]');
        }
        // `lane:cleanup` refuses unless its whole relative-import closure matches origin/main. The
        // check runs after the module graph is evaluated, so it guards the modules' behaviour, not
        // their import-time side effects.
        assertTrustedImportClosure(fileURLToPath(import.meta.url), primaryRoot, snapshotImportSpecifiers);
        if (retryQueued) {
            await retryQueuedCleanup(primaryRoot);
        } else if (reconcileKey !== undefined) {
            const outcome = await runReconcileCleanupRecord(primaryRoot, reconcileKey);
            console.log(`${outcome.status} ${quoteStatus(outcome.lane)}: ${quoteStatus(outcome.reason)}`);
        } else {
            await runCleanup(primaryRoot);
        }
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
