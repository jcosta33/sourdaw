import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { assertTrustedExecutingBlob, githubAuthorizationGitEnv, originMainBlob } from './githubAppIdentity.ts';
import { fail } from './prContract.ts';

import type { TrustedPublishRuntime } from './publish-lane/contracts.ts';

export type TrustedLauncherBindingIo = {
    realpath: (path: string) => string;
    readFile: (path: string) => string;
    authorizationEnv: () => NodeJS.ProcessEnv;
    originMainBlob: typeof originMainBlob;
    assertExecutingBlob: typeof assertTrustedExecutingBlob;
};

const productionTrustedLauncherBindingIo: TrustedLauncherBindingIo = {
    realpath: realpathSync,
    readFile: (path) => readFileSync(path, 'utf8'),
    authorizationEnv: githubAuthorizationGitEnv,
    originMainBlob,
    assertExecutingBlob: assertTrustedExecutingBlob,
};

function executingScript(name: string): string {
    return join(dirname(fileURLToPath(import.meta.url)), name);
}

export function bindPublishLauncher(
    runtime: TrustedPublishRuntime,
    io: TrustedLauncherBindingIo = productionTrustedLauncherBindingIo
): NodeJS.ProcessEnv {
    const executingFile = executingScript('publishLane.ts');
    const cwd = process.cwd();
    const authorizationEnv = io.authorizationEnv();
    if (io.realpath(cwd) !== io.realpath(runtime.primaryRoot)) {
        fail('lane:publish must be launched from the protected primary checkout');
    }
    const executingBlob = io.originMainBlob(
        'scripts/publishLane.ts',
        cwd,
        authorizationEnv,
        runtime.gitPath,
        runtime.originCommit
    );
    if (executingBlob === undefined) {
        fail('lane:publish source is unavailable at the trusted execution pin');
    }
    io.assertExecutingBlob('scripts/publishLane.ts', executingFile, executingBlob, io.readFile(executingFile));
    return authorizationEnv;
}

export function bindSyncParentLauncher(
    runtime: TrustedPublishRuntime,
    io: TrustedLauncherBindingIo = productionTrustedLauncherBindingIo
): NodeJS.ProcessEnv {
    const cwd = process.cwd();
    if (io.realpath(cwd) !== io.realpath(runtime.primaryRoot)) {
        fail('lane:sync-parent requires the protected primary checkout');
    }
    const authorizationEnv = io.authorizationEnv();
    const executingFile = executingScript('syncParentLane.ts');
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
