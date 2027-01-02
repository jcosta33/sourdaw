import { realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

import { canonicalDestination } from '../customLanePath.ts';
import { folderIsAbsent, isExpectedReviewLaneName } from '../laneOperationProbe.ts';
import { nativeGitWorktreePath } from '../pr-contract/shared.ts';

import { fail } from '../prContract.ts';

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


export function inside(parent: string, candidate: string): boolean {
    const path = relative(parent, candidate);
    return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

export function canonicalPath(path: string): string {
    const absolute = resolve(path);
    try {
        return realpathSync(absolute);
    } catch {
        return absolute;
    }
}

export function matchingWorktrees(target: string, worktrees: Worktree[]): Worktree[] {
    const canonicalTarget = canonicalPath(target);
    return worktrees.filter((worktree) => canonicalPath(worktree.path) === canonicalTarget);
}

export function isExpectedReviewLanePath(target: string, primaryRoot: string): boolean {
    const canonicalPrimaryRoot = canonicalPath(primaryRoot);
    const canonicalTarget = canonicalPath(target);
    const legacyRoot = canonicalPath(join(canonicalPrimaryRoot, '.agents', 'review-worktrees'));
    if (canonicalTarget !== legacyRoot && inside(legacyRoot, canonicalTarget)) {
        return relative(legacyRoot, canonicalTarget).split(sep).filter(Boolean).length === 1;
    }
    const agentWorktreesRoot = canonicalPath(join(canonicalPrimaryRoot, '.agents', 'worktrees'));
    if (canonicalTarget === agentWorktreesRoot || !inside(agentWorktreesRoot, canonicalTarget)) {
        return false;
    }
    const segments = relative(agentWorktreesRoot, canonicalTarget).split(sep).filter(Boolean);
    if (segments.length === 1) {
        return isExpectedReviewLaneName(segments[0]!);
    }
    return segments.length === 2 && segments[0]?.toLowerCase() === 'review';
}

export function parseReviewLanePrNumber(name: string): number | undefined {
    const match = /(?:^|[-_])(\d+)(?:[-_]|$)/.exec(name);
    if (match === null || match[1] === undefined) {
        return undefined;
    }
    const parsed = Number.parseInt(match[1], 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export function parseWorktrees(value: string): Worktree[] {
    return value
        .split('\0\0')
        .filter((record) => record !== '')
        .map((record) => {
            const fields = record.split('\0');
            const worktree = fields.find((field) => field.startsWith('worktree '))?.slice('worktree '.length);
            const head = fields.find((field) => field.startsWith('HEAD '))?.slice('HEAD '.length);
            if (worktree === undefined || head === undefined) {
                fail('git returned malformed worktree state');
            }
            const branch = fields.find((field) => field.startsWith('branch '))?.slice('branch refs/heads/'.length);
            const locked = fields.find((field) => field === 'locked' || field.startsWith('locked '));
            return {
                path: nativeGitWorktreePath(worktree),
                head,
                branch,
                bare: fields.includes('bare'),
                detached: fields.includes('detached'),
                locked: locked !== undefined,
                lockReason: locked?.slice('locked '.length) || undefined,
                prunable: fields.some((field) => field === 'prunable' || field.startsWith('prunable ')),
            };
        });
}

export function resolveLaneTarget(arg: string, primaryRoot: string): string {
    const absolute = isAbsolute(arg) ? arg : resolve(primaryRoot, arg);
    return folderIsAbsent(absolute) ? canonicalDestination(absolute) : realpathSync(absolute);
}
