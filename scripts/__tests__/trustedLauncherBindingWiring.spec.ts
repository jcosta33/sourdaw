import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
    assertTrustedClaimLauncherBinding,
    bindClaimLauncher,
    type ClaimLauncherBindingIo,
} from '../claimTrackerIssue.ts';
import { assertTrustedExecutingBlob } from '../githubAppIdentity.ts';
import { bindPublishLauncher, type PublishLauncherBindingIo } from '../publishLane.ts';
import { bindSyncParentLauncher, type SyncParentLauncherBindingIo } from '../syncParentLauncherBinding.ts';

const runtime = {
    primaryRoot: '/protected/primary',
    commonDir: '/protected/primary/.git',
    gitPath: '/trusted/git',
    ghPath: '/trusted/gh',
    originCommit: 'a'.repeat(40),
};
const authorizationEnv: NodeJS.ProcessEnv = { GH_TOKEN: 'authorization-sentinel' };

function scriptPath(name: string): string {
    return join(import.meta.dirname, '..', name);
}

describe('production launcher-binding argument wiring', () => {
    it('pins the issue:claim wiring to the real cwd, primary root, executing source and origin blob', () => {
        const realpathCalls: string[] = [];
        const readCalls: string[] = [];
        const originCalls: unknown[][] = [];
        const bindings: unknown[] = [];
        const io: ClaimLauncherBindingIo = {
            realpath: (path) => {
                realpathCalls.push(path);
                return `resolved:${path}`;
            },
            readFile: (path) => {
                readCalls.push(path);
                return 'executing-source';
            },
            authorizationEnv: () => authorizationEnv,
            originMainBlob: (...args) => {
                originCalls.push(args);
                return 'origin-source';
            },
            assertBinding: (binding) => {
                bindings.push(binding);
            },
        };

        bindClaimLauncher(runtime, io);

        const executingFile = scriptPath('claimTrackerIssue.ts');
        expect(realpathCalls).toEqual([process.cwd(), runtime.primaryRoot]);
        expect(readCalls).toEqual([executingFile]);
        expect(originCalls).toEqual([
            ['scripts/claimTrackerIssue.ts', process.cwd(), authorizationEnv, runtime.gitPath, runtime.originCommit],
        ]);
        expect(bindings).toEqual([
            {
                resolvedCwd: `resolved:${process.cwd()}`,
                resolvedPrimaryRoot: `resolved:${runtime.primaryRoot}`,
                executingFile,
                executingSource: 'executing-source',
                originSource: 'origin-source',
            },
        ]);
    });

    it('pins the lane:publish wiring to the real cwd, primary root, executing source and origin blob', () => {
        const realpathCalls: string[] = [];
        const readCalls: string[] = [];
        const originCalls: unknown[][] = [];
        const assertCalls: unknown[][] = [];
        const io: PublishLauncherBindingIo = {
            realpath: (path) => {
                realpathCalls.push(path);
                return '/resolved-primary';
            },
            readFile: (path) => {
                readCalls.push(path);
                return 'executing-source';
            },
            authorizationEnv: () => authorizationEnv,
            originMainBlob: (...args) => {
                originCalls.push(args);
                return 'origin-source';
            },
            assertExecutingBlob: (...args) => {
                assertCalls.push(args);
            },
        };

        expect(bindPublishLauncher(runtime, io)).toBe(authorizationEnv);

        const executingFile = scriptPath('publishLane.ts');
        expect(realpathCalls).toEqual([process.cwd(), runtime.primaryRoot]);
        expect(readCalls).toEqual([executingFile]);
        expect(originCalls).toEqual([
            ['scripts/publishLane.ts', process.cwd(), authorizationEnv, runtime.gitPath, runtime.originCommit],
        ]);
        expect(assertCalls).toEqual([['scripts/publishLane.ts', executingFile, 'origin-source', 'executing-source']]);
    });

    it('pins the lane:sync-parent wiring to the real cwd, primary root, executing source and origin blob', () => {
        const realpathCalls: string[] = [];
        const readCalls: string[] = [];
        const originCalls: unknown[][] = [];
        const assertCalls: unknown[][] = [];
        const io: SyncParentLauncherBindingIo = {
            realpath: (path) => {
                realpathCalls.push(path);
                return '/resolved-primary';
            },
            readFile: (path) => {
                readCalls.push(path);
                return 'executing-source';
            },
            authorizationEnv: () => authorizationEnv,
            originMainBlob: (...args) => {
                originCalls.push(args);
                return 'origin-source';
            },
            assertExecutingBlob: (...args) => {
                assertCalls.push(args);
            },
        };

        expect(bindSyncParentLauncher(runtime, io)).toBe(authorizationEnv);

        const executingFile = scriptPath('syncParentLane.ts');
        expect(realpathCalls).toEqual([process.cwd(), runtime.primaryRoot]);
        expect(readCalls).toEqual([executingFile]);
        expect(originCalls).toEqual([
            ['scripts/syncParentLane.ts', runtime.primaryRoot, authorizationEnv, runtime.gitPath, runtime.originCommit],
        ]);
        expect(assertCalls).toEqual([
            ['scripts/syncParentLane.ts', executingFile, 'origin-source', 'executing-source'],
        ]);
    });

    it('refuses issue:claim through the real binding when the wired realpaths disagree or the origin blob is missing', () => {
        const disagree = {
            realpath: () => '/resolved',
            readFile: () => 'executing-source',
            authorizationEnv: () => authorizationEnv,
            originMainBlob: () => 'origin-source',
            assertBinding: assertTrustedClaimLauncherBinding,
        };
        const cwd = process.cwd();
        expect(() =>
            bindClaimLauncher(runtime, {
                ...disagree,
                realpath: (path) => (path === cwd ? '/lane' : '/primary'),
            })
        ).toThrow(/issue:claim must be launched from the protected primary checkout/);
        expect(() => bindClaimLauncher(runtime, { ...disagree, originMainBlob: () => undefined })).toThrow(
            'scripts/claimTrackerIssue.ts has no blob on origin/main; refusing to run an unverifiable copy'
        );
    });

    it('refuses lane:publish through the real binding when the wired realpaths disagree or the origin blob is missing', () => {
        const assertCalls: unknown[][] = [];
        const io: PublishLauncherBindingIo = {
            realpath: () => '/resolved',
            readFile: () => 'executing-source',
            authorizationEnv: () => authorizationEnv,
            originMainBlob: () => 'origin-source',
            assertExecutingBlob: (...args) => {
                assertCalls.push(args);
            },
        };

        expect(() =>
            bindPublishLauncher(runtime, {
                ...io,
                realpath: (path) => (path === process.cwd() ? '/lane' : '/primary'),
            })
        ).toThrow(/lane:publish must be launched from the protected primary checkout/);
        expect(() => bindPublishLauncher(runtime, { ...io, originMainBlob: () => undefined })).toThrow(
            'lane:publish source is unavailable at the trusted execution pin'
        );
        expect(assertCalls).toEqual([]);
    });

    it('refuses lane:sync-parent through the real binding when the wired realpaths disagree or the origin blob is missing', () => {
        const io: SyncParentLauncherBindingIo = {
            realpath: () => '/resolved',
            readFile: () => 'executing-source',
            authorizationEnv: () => authorizationEnv,
            originMainBlob: () => 'origin-source',
            assertExecutingBlob: assertTrustedExecutingBlob,
        };

        expect(() =>
            bindSyncParentLauncher(runtime, {
                ...io,
                realpath: (path) => (path === process.cwd() ? '/lane' : '/primary'),
            })
        ).toThrow(/lane:sync-parent requires the protected primary checkout/);
        expect(() => bindSyncParentLauncher(runtime, { ...io, originMainBlob: () => undefined })).toThrow(
            'scripts/syncParentLane.ts has no blob on origin/main; refusing to run an unverifiable copy'
        );
    });
});
