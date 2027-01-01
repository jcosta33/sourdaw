import { realpathSync } from 'node:fs';
import { basename } from 'node:path';

import { locateGuardWorktree, readCustomLaneId } from '../customLanePath.ts';
import { githubAuthorizationGitEnv, spawnCapture } from '../githubAppIdentity.ts';

export function hasExplicitTarget(args: string[]): boolean {
    const ignoredRoots = new Set(['.', 'bench', 'check', 'clippy', 'fuzz', 'run', 'scripts', 'src', 'test', 'watch']);
    const scopedOptions = new Set(['--bench', '--bin', '--example', '--package', '--test', '-p']);
    return args.some((argument, index) => {
        if (argument === '--' || argument.startsWith('-') || ignoredRoots.has(argument)) {
            return false;
        }
        const previous = args[index - 1];
        if (previous !== undefined && scopedOptions.has(previous)) {
            return true;
        }
        if (previous !== undefined && previous !== '--' && previous.startsWith('-')) {
            return false;
        }
        return true;
    });
}

export type DetectedLane = {
    primaryRoot: string;
    laneName: string;
    branch: string;
    headSha: string;
    worktreePath: string;
};

const defaultCapture = (command: string, args: string[], cwd?: string): string =>
    spawnCapture(command, args, { cwd, env: githubAuthorizationGitEnv(), trim: false });

export function detectAuthorLane(
    cwd: string = process.cwd(),
    capture: (command: string, args: string[], cwd?: string) => string = defaultCapture,
    resolveExisting: (path: string) => string = realpathSync
): DetectedLane | undefined {
    let checkout: ReturnType<typeof locateGuardWorktree> | undefined;
    try {
        checkout = locateGuardWorktree(cwd, capture, resolveExisting);
    } catch {
        checkout = undefined;
    }
    if (checkout === undefined) {
        return undefined;
    }
    const { primaryRoot, toplevel, canonicalToplevel, managed } = checkout;
    const laneName = readCustomLaneId(primaryRoot, canonicalToplevel) ?? (managed ? basename(toplevel) : undefined);
    if (laneName === undefined) {
        return undefined;
    }
    return {
        primaryRoot,
        laneName,
        branch: capture('git', ['rev-parse', '--abbrev-ref', 'HEAD'], cwd).trim(),
        headSha: capture('git', ['rev-parse', 'HEAD'], cwd).trim(),
        worktreePath: managed ? toplevel : canonicalToplevel,
    };
}
