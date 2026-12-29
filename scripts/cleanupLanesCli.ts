#!/usr/bin/env node

import { lstatSync } from 'node:fs';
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

async function main(): Promise<number> {
    try {
        const args = process.argv.slice(2);
        const primaryRoot = resolvePrimaryRoot();
        if (args[0] === '--status' && args.length === 1) {
            const { records, backoffUntil } = readCleanupStatusState(primaryRoot);
            const worktrees = parseWorktrees(
                spawnCapture('git', ['worktree', 'list', '--porcelain', '-z'], {
                    cwd: primaryRoot,
                    env: githubAuthorizationGitEnv(),
                    trim: false,
                })
            );
            for (const record of records) {
                const path = record.identity.path;
                const entry = lstatSync(path, { throwIfNoEntry: false });
                const lane = worktrees.find((item) => item.path === path);
                const pathKind = entry === undefined ? 'path absent' : 'path present';
                let registration = 'unregistered';
                if (lane !== undefined) {
                    registration = `registered branch ${JSON.stringify(lane.branch ?? 'detached')} ` +
                        `head ${JSON.stringify(lane.head)}`;
                }
                const owner = lane?.lockReason === AUTHOR_LOCK_REASON ? 'Sourdaw author' : 'owner unknown';
                let action = 'preserve and ask the lane owner to reconcile custody';
                if (record.status === 'removed') {
                    action = 'saved record removed; preserve any current path and reconcile custody';
                } else if (
                    entry !== undefined &&
                    lane !== undefined &&
                    !lane.prunable &&
                    (!lane.locked || lane.lockReason === AUTHOR_LOCK_REASON)
                ) {
                    const customId = readCustomLaneId(primaryRoot, path);
                    const current = laneIdentity(lane, customId);
                    if (sameLaneIdentity(record.identity, current)) {
                        const retry = new Date(Math.max(record.nextAttemptAt, backoffUntil));
                        if (Number.isFinite(retry.getTime())) {
                            action = `earliest retry ${retry.toISOString()}; native worker re-proves eligibility`;
                        }
                    }
                }
                console.log(
                    `${record.status} ${JSON.stringify(path)}: ${pathKind}; ${registration}; ${owner}; ` +
                    `last reason ${JSON.stringify(cleanupFailureReason(record.reason))}; ${action}`
                );
            }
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
        console.error(cleanupFailureReason(error));
        return 1;
    }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    void main().then((code) => {
        process.exitCode = code;
    });
}
