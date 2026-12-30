import { readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';

import { fail } from '../prContract.ts';

import { githubAuthorizationGitEnv } from './child-env.ts';
import { spawnCapture } from './child-processes.ts';

export function resolvePrimaryRoot(
    capture: (command: string, args: string[], cwd?: string) => string = (command, args, cwd) =>
        spawnCapture(command, args, { cwd, env: githubAuthorizationGitEnv() }),
    cwd: string = process.cwd(),
    resolveExisting: (path: string) => string = realpathSync
): string {
    const common = capture('git', ['rev-parse', '--git-common-dir'], cwd).trim();
    const absolute = isAbsolute(common) ? common : resolve(cwd, common);
    return dirname(resolveExisting(absolute));
}

export function assertTrustedExecutingBlob(
    repoRelativePath: string,
    executingFile: string,
    originBlob: string | undefined,
    executingSource: string = readFileSync(executingFile, 'utf8'),
    revision: string = 'origin/main'
): void {
    if (originBlob === undefined) {
        fail(`${repoRelativePath} has no blob on ${revision}; refusing to run an unverifiable copy`);
    }
    if (originBlob !== executingSource) {
        fail(`${repoRelativePath} does not match ${revision}; refusing to run a mutated copy`);
    }
}
