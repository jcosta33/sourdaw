import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { assertTrustedExecutingBlob, githubAuthorizationGitEnv, originMainBlob } from './githubAppIdentity.ts';
import { fail } from './prContract.ts';

import type { TrustedPublishRuntime } from './publishLane.ts';

export type SyncParentLauncherBindingIo = {
    realpath: (path: string) => string;
    readFile: (path: string) => string;
    authorizationEnv: () => NodeJS.ProcessEnv;
    originMainBlob: typeof originMainBlob;
    assertExecutingBlob: typeof assertTrustedExecutingBlob;
};

const productionSyncParentLauncherBindingIo: SyncParentLauncherBindingIo = {
    realpath: realpathSync,
    readFile: (path) => readFileSync(path, 'utf8'),
    authorizationEnv: githubAuthorizationGitEnv,
    originMainBlob,
    assertExecutingBlob: assertTrustedExecutingBlob,
};

export function bindSyncParentLauncher(
    runtime: TrustedPublishRuntime,
    io: SyncParentLauncherBindingIo = productionSyncParentLauncherBindingIo
): NodeJS.ProcessEnv {
    const cwd = process.cwd();
    if (io.realpath(cwd) !== io.realpath(runtime.primaryRoot)) {
        fail('lane:sync-parent requires the protected primary checkout');
    }
    const authorizationEnv = io.authorizationEnv();
    const executingFile = join(dirname(fileURLToPath(import.meta.url)), 'syncParentLane.ts');
    io.assertExecutingBlob(
        'scripts/syncParentLane.ts',
        executingFile,
        io.originMainBlob(
            'scripts/syncParentLane.ts',
            runtime.primaryRoot,
            authorizationEnv,
            runtime.gitPath,
            runtime.originCommit
        ),
        io.readFile(executingFile)
    );
    return authorizationEnv;
}
