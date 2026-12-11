#!/usr/bin/env node

// Restamps every existing author lane's worktree git config with the author App's commit
// identity — the stamp `lane:open` now applies at creation. Lanes opened before the stamp
// existed commit under whatever global identity the machine carries, and `lane:publish`
// refuses commits authored as anyone but the App, so this is the backfill route that
// refusal names. Offline by construction: git only, no gh, no tokens, no network.
//
// Idempotent: a lane already carrying the identity is reported as such and rewritten
// harmlessly, and `extensions.worktreeConfig` — a primary-config write shared by every
// worktree — is simply set again.

import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
    AUTHOR_BOT_COMMIT_EMAIL,
    AUTHOR_BOT_COMMIT_NAME,
    AUTHOR_LOCK_REASON,
    assertTrustedImportClosure,
    resolvePrimaryRoot,
    spawnCapture,
    spawnRun,
} from './githubAppIdentity.ts';
import {
    authorIdentityExtensionArgs,
    authorIdentityExtensionReadArgs,
    authorIdentityWorktreeArgs,
} from './openLane.ts';
import { fail, isLaneBranch } from './prContract.ts';
import { parseWorktrees, type Worktree } from './removeLane.ts';
import { enableSharedWorktreeConfig, sharedConfigWriteEnv } from './sharedGitConfig.ts';
import { snapshotImportSpecifiers } from './trustedGithubWriteBootstrap.ts';

export const STAMP_LANE_IDENTITY_USAGE = 'usage: pnpm lane:identity';

/** The lanes the App owns: worktrees locked `active:sourdaw-author` on a lane branch (typed or legacy `agent/`). */
export function authorLanes(worktrees: Worktree[]): Worktree[] {
    return worktrees.filter(
        (lane) =>
            lane.locked &&
            lane.lockReason === AUTHOR_LOCK_REASON &&
            lane.branch !== undefined &&
            isLaneBranch(lane.branch)
    );
}

export type LaneIdentityStamp = { lane: string; changedKeys: string[] };

/** A locked lane that is no worktree root on disk is `missing`: it is reported, and the run goes on. */
export type LaneIdentityRun = { stamps: LaneIdentityStamp[]; missing: string[] };

export type StampLaneIdentityPort = {
    worktrees: () => Worktree[];
    /** Whether `path` exists and git resolves it as its own worktree root. */
    isWorktreeRoot: (path: string) => boolean;
    /** Runs one git command in `cwd`, failing loudly on a nonzero exit; `env` replaces the process's. */
    run: (command: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv) => void;
    /** Reads one git config value in `cwd`; `undefined` when the key is unset. */
    configValue: (args: string[], cwd: string) => string | undefined;
    log: (message: string) => void;
};

const IDENTITY_KEYS: Array<{ key: string; expected: string }> = [
    { key: 'user.name', expected: AUTHOR_BOT_COMMIT_NAME },
    { key: 'user.email', expected: AUTHOR_BOT_COMMIT_EMAIL },
    { key: 'commit.gpgsign', expected: 'false' },
];

export function stampLaneIdentities(port: StampLaneIdentityPort): LaneIdentityRun {
    const stamps: LaneIdentityStamp[] = [];
    const missing: string[] = [];
    for (const lane of authorLanes(port.worktrees())) {
        // Git never marks a locked worktree prunable, so a deleted lane directory still lists here,
        // and a directory without its `.git` link would let git walk up and stamp the primary.
        if (!port.isWorktreeRoot(lane.path)) {
            missing.push(lane.path);
            port.log(`${lane.path} is missing on disk; skipped`);
            continue;
        }
        // The extension must be on before the `--worktree` reads below work; it lives in the
        // primary's common config, so enabling it here covers every later lane too.
        enableSharedWorktreeConfig(
            () => port.configValue(authorIdentityExtensionReadArgs(), lane.path),
            () => port.run('git', authorIdentityExtensionArgs(), lane.path, sharedConfigWriteEnv())
        );
        const before = new Map(
            IDENTITY_KEYS.map(({ key }) => [key, port.configValue(['config', '--worktree', '--get', key], lane.path)])
        );
        for (const args of authorIdentityWorktreeArgs()) {
            port.run('git', args, lane.path);
        }
        const changedKeys = IDENTITY_KEYS.filter(({ key, expected }) => before.get(key) !== expected).map(
            ({ key }) => key
        );
        stamps.push({ lane: lane.path, changedKeys });
        port.log(
            changedKeys.length === 0
                ? `${lane.path} already carries the author identity`
                : `${lane.path} stamped: ${changedKeys.join(', ')}`
        );
    }
    return { stamps, missing };
}

/** Logs the run's totals; a missing lane fails the run so the stale lock does not go unnoticed. */
export function summarizeLaneIdentityRun(run: LaneIdentityRun, log: (message: string) => void): number {
    const checked = run.stamps.length;
    const restamped = run.stamps.filter((stamp) => stamp.changedKeys.length > 0).length;
    const totals = `${String(checked)} author ${checked === 1 ? 'lane' : 'lanes'} checked, ${String(restamped)} restamped`;
    if (run.missing.length === 0) {
        log(totals);
        return 0;
    }
    log(`${totals}, ${String(run.missing.length)} missing on disk`);
    return 1;
}

export function shellPort(cwd: string = process.cwd()): StampLaneIdentityPort {
    const primaryRoot = resolvePrimaryRoot(undefined, cwd);
    return {
        worktrees: () =>
            parseWorktrees(spawnCapture('git', ['worktree', 'list', '--porcelain', '-z'], { cwd: primaryRoot })),
        isWorktreeRoot: (path) => {
            if (!existsSync(path)) {
                return false;
            }
            const topLevel = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: path, encoding: 'utf8' });
            return topLevel.status === 0 && realpathSync(topLevel.stdout.trim()) === realpathSync(path);
        },
        run: (command, args, runCwd, env) => {
            spawnRun(command, args, { cwd: runCwd, env });
        },
        // `git config --get` answers exit 1 for an unset key: that is a value of this read, not a
        // failure, so it comes back as undefined instead of a thrown error.
        configValue: (args, configCwd) => {
            const result = spawnSync('git', args, { cwd: configCwd, encoding: 'utf8', shell: false });
            if (result.status === 1) {
                return undefined;
            }
            if (result.error !== undefined) {
                throw result.error;
            }
            if (result.status !== 0) {
                throw new Error(result.stderr.trim() || `git ${args.join(' ')} failed with exit ${result.status}`);
            }
            return result.stdout.trim();
        },
        log: (message) => {
            console.log(message);
        },
    };
}

function main(): number {
    try {
        if (process.argv.length > 2) {
            fail(STAMP_LANE_IDENTITY_USAGE);
        }
        const cwd = process.cwd();
        // `lane:identity` holds no GitHub credential and refuses unless its whole relative-import
        // closure matches origin/main. The check runs after the module graph is evaluated, so it
        // guards the modules' behaviour, not their import-time side effects.
        assertTrustedImportClosure(fileURLToPath(import.meta.url), cwd, snapshotImportSpecifiers);
        const port = shellPort(cwd);
        return summarizeLaneIdentityRun(stampLaneIdentities(port), port.log);
    } catch (error) {
        console.error(error instanceof Error ? error.message : error);
        return 1;
    }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    process.exit(main());
}
