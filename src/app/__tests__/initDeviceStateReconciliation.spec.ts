import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type RootInstallation =
    | { kind: 'installed'; preservesLivePlayback?: boolean }
    | { kind: 'reset' };

const mocks = vi.hoisted(() => ({
    subscribe: vi.fn((_listener: (docId?: string, hint?: { readonly localSlots: readonly string[] }) => void) =>
        vi.fn()
    ),
    subscribeRoot: vi.fn((_listener: (installation: RootInstallation) => void) => vi.fn()),
    subscribeProjections: vi.fn((_listener: () => void) => vi.fn()),
    retire: vi.fn(),
    retireWorklets: vi.fn(() => ({ token: Symbol('root'), trackIds: ['track-1'], diagnostics: [] })),
    project: vi.fn(),
    getDocument: vi.fn((_id: string) => undefined),
    captureRootIdentity: vi.fn(() => JSON.stringify({ rootIdentityEpoch: 0 })),
    toasterSweep: vi.fn(),
    levainSweep: vi.fn(),
    crumbsSweep: vi.fn(),
    grinderSweep: vi.fn(),
    externalPluginSweep: vi.fn(),
    configureSampleAccess: vi.fn((_capture: (deviceId: string) => number | null) => vi.fn()),
    initSamplePush: vi.fn(() => vi.fn()),
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({ retireCrumbsWorkletsForRootReplacement: mocks.retireWorklets }));
vi.mock('#/modules/Arrangement/useCases', () => ({
    projectTrackToLiveStrip: mocks.project,
    reconcileExternalPluginStatesFromProject: mocks.externalPluginSweep,
}));
vi.mock('#/modules/CrdtDocument/useCases', () => ({
    DOC_PREFIX_ROOT: 'root',
    subscribeToCrdtChanges: mocks.subscribe,
    subscribeToActiveRootInstallations: mocks.subscribeRoot,
    subscribeToProjectStoreProjections: mocks.subscribeProjections,
    getCrdtDoc: mocks.getDocument,
    captureProjectRootIdentity: mocks.captureRootIdentity,
}));
// The seam is document glue and nothing else: three owner sweeps it runs in
// registration order and a document filter it owns.
vi.mock('#/modules/Toaster/useCases', () => ({ reconcileToasterKitsFromProject: mocks.toasterSweep }));
vi.mock('#/modules/Levain/useCases', () => ({ reconcileLevainDeviceStatesFromProject: mocks.levainSweep }));
vi.mock('#/modules/Crumbs/useCases', () => ({
    reconcileCrumbsDeviceStatesFromProject: mocks.crumbsSweep,
    retireCrumbsProjectSessions: mocks.retire,
    configureCrumbsSampleProjectAccess: mocks.configureSampleAccess,
}));
vi.mock('#/modules/Grinder/useCases', () => ({
    reconcileGrinderNeuralModelsFromProject: mocks.grinderSweep,
}));
vi.mock('../initCrumbsSamplePush', () => ({ initCrumbsSamplePush: mocks.initSamplePush }));

import { initDeviceStateReconciliation } from '../initDeviceStateReconciliation';

/** The sweep runs one microtask after the notification, coalesced. */
function flushSweep(): Promise<void> {
    return Promise.resolve();
}

function documentOriginListener(): (docId?: string, hint?: { readonly localSlots: readonly string[] }) => void {
    const listener = mocks.subscribe.mock.calls.at(-1)?.[0];
    if (listener === undefined) {
        throw new Error('subscription was not registered');
    }
    return listener;
}

function installedRoot(preservesLivePlayback = false): RootInstallation {
    return { kind: 'installed', preservesLivePlayback };
}

function completeProjection(): void {
    const listener = mocks.subscribeProjections.mock.calls.at(-1)?.[0];
    if (listener === undefined) {
        throw new Error('projection subscription was not registered');
    }
    listener();
}

describe('initDeviceStateReconciliation', () => {
    let stop: (() => void) | undefined;

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.project.mockReset();
        mocks.project.mockReturnValue({ status: 'discarded' });
        mocks.captureRootIdentity.mockReturnValue('root-0');
        stop = initDeviceStateReconciliation();
    });

    afterEach(() => {
        stop?.();
    });

    it('runs every owner sweep on a root-document change', async () => {
        documentOriginListener()('root');
        await flushSweep();

        expect(mocks.toasterSweep).toHaveBeenCalledTimes(1);
        expect(mocks.levainSweep).toHaveBeenCalledTimes(1);
        expect(mocks.crumbsSweep).toHaveBeenCalledTimes(1);
        expect(mocks.grinderSweep).toHaveBeenCalledTimes(1);
        expect(mocks.externalPluginSweep).toHaveBeenCalledTimes(1);
    });

    it('skips external plugin reconciliation on local-slot changes while still running owner sweeps', async () => {
        documentOriginListener()('root', { localSlots: ['tracks'] });
        await flushSweep();

        expect(mocks.toasterSweep).toHaveBeenCalledTimes(1);
        expect(mocks.externalPluginSweep).not.toHaveBeenCalled();
    });

    it('runs external plugin reconciliation when a burst includes a document-origin change after a local-slot change', async () => {
        const listener = documentOriginListener();
        listener('root', { localSlots: ['tracks'] });
        listener('root');
        listener('root', { localSlots: ['mixer'] });
        await flushSweep();

        expect(mocks.externalPluginSweep).toHaveBeenCalledTimes(1);
    });

    it('registers the current sample owner reader and disposes that registration', () => {
        expect(mocks.configureSampleAccess).toHaveBeenCalledExactlyOnceWith(expect.any(Function));
        const capture = mocks.configureSampleAccess.mock.calls.at(-1)?.[0];
        if (!capture) {
            throw new Error('Expected the actual sample owner reader');
        }
        expect(capture('missing-crumbs-device')).toBeNull();
        expect(mocks.getDocument).toHaveBeenCalledExactlyOnceWith('root');
        expect(mocks.captureRootIdentity).toHaveBeenCalledTimes(2);
        const dispose = mocks.configureSampleAccess.mock.results.at(-1)?.value;
        if (!dispose) {
            throw new Error('Expected the sample access disposer');
        }
        stop?.();
        stop = undefined;
        expect(dispose).toHaveBeenCalledExactlyOnceWith();
    });

    it('retires sessions once per new root and disposes the installation listener', () => {
        const listener = mocks.subscribeRoot.mock.calls[0]?.[0];
        const dispose = mocks.subscribeRoot.mock.results[0]?.value;
        if (!listener || !dispose) {
            throw new Error('Expected the root installation subscription');
        }
        listener(installedRoot());
        expect(mocks.retire).not.toHaveBeenCalled();
        mocks.captureRootIdentity.mockReturnValue('root-1');
        listener(installedRoot());
        listener(installedRoot());
        expect(mocks.retire).toHaveBeenCalledOnce();
        stop?.();
        stop = undefined;
        expect(dispose).toHaveBeenCalledOnce();
    });

    it('retires worklets synchronously for a reset installation and projects the latest root after the sweep', async () => {
        const listener = mocks.subscribeRoot.mock.calls.at(-1)?.[0];
        if (!listener) {
            throw new Error('Expected the root installation listener');
        }
        mocks.captureRootIdentity.mockReturnValue('root-1');
        listener({ kind: 'reset' });
        expect(mocks.retireWorklets).toHaveBeenCalledOnce();
        expect(mocks.project).not.toHaveBeenCalled();
        documentOriginListener()('root');
        completeProjection();
        await flushSweep();
        expect(mocks.project).toHaveBeenCalledWith({
            mode: 'retired-crumbs',
            trackId: 'track-1',
            token: expect.any(Symbol),
        });
        expect(mocks.crumbsSweep.mock.invocationCallOrder[0]).toBeLessThan(mocks.project.mock.invocationCallOrder[0]!);
    });

    it('does not consume C retirement on the queued B change', async () => {
        const listener = mocks.subscribeRoot.mock.calls.at(-1)?.[0];
        if (!listener) {
            throw new Error('Expected the root installation listener');
        }
        mocks.captureRootIdentity.mockReturnValue('root-B');
        listener(installedRoot());
        documentOriginListener()('root');
        mocks.captureRootIdentity.mockReturnValue('root-C');
        listener(installedRoot());
        await flushSweep();
        expect(mocks.project).not.toHaveBeenCalled();
        completeProjection();
        await flushSweep();
        expect(mocks.project).toHaveBeenCalledOnce();
    });

    it('keeps the newest retirement if a newer root installs during retirement', async () => {
        const listener = mocks.subscribeRoot.mock.calls.at(-1)?.[0];
        if (!listener) {
            throw new Error('Expected root listener');
        }
        const newestToken = Symbol('newest');
        mocks.retireWorklets
            .mockImplementationOnce(() => {
                mocks.captureRootIdentity.mockReturnValue('root-C');
                listener(installedRoot());
                return { token: Symbol('old'), trackIds: ['old'], diagnostics: [] };
            })
            .mockImplementationOnce(() => ({ token: newestToken, trackIds: ['new'], diagnostics: [] }));
        mocks.captureRootIdentity.mockReturnValue('root-B');
        listener(installedRoot());
        documentOriginListener()('root');
        completeProjection();
        await flushSweep();
        expect(mocks.project).toHaveBeenCalledExactlyOnceWith({
            mode: 'retired-crumbs',
            trackId: 'new',
            token: newestToken,
        });
    });

    it('retries only a temporary refusal after a later same-root change', async () => {
        const listener = mocks.subscribeRoot.mock.calls.at(-1)?.[0];
        if (!listener) {
            throw new Error('Expected root listener');
        }
        mocks.retireWorklets.mockReturnValueOnce({
            token: Symbol('root'),
            trackIds: ['healthy', 'blocked', 'permanent'],
            diagnostics: [],
        });
        mocks.project.mockImplementation((input) => {
            if (
                input.trackId === 'blocked' &&
                mocks.project.mock.calls.filter(([call]) => call.trackId === 'blocked').length === 1
            ) {
                return { status: 'retry' };
            }
            if (input.trackId === 'permanent') {
                return { status: 'discarded' };
            }
            return { status: 'rehydrated' };
        });
        mocks.captureRootIdentity.mockReturnValue('root-1');
        listener(installedRoot());
        documentOriginListener()('root');
        completeProjection();
        await flushSweep();
        documentOriginListener()('root');
        await flushSweep();
        expect(mocks.project.mock.calls.map(([input]) => input.trackId)).toEqual([
            'healthy',
            'blocked',
            'permanent',
            'blocked',
        ]);
        documentOriginListener()('root');
        await flushSweep();
        expect(mocks.project).toHaveBeenCalledTimes(4);
    });

    it('retries a pending retirement after a content-preserving fork advances the root', async () => {
        const listener = mocks.subscribeRoot.mock.calls.at(-1)?.[0];
        if (!listener) {
            throw new Error('Expected root listener');
        }
        const token = Symbol('retired');
        mocks.retireWorklets.mockReturnValueOnce({
            token,
            trackIds: ['blocked'],
            diagnostics: [],
        });
        mocks.project.mockImplementation((input) => {
            const attempts = mocks.project.mock.calls.filter(([call]) => call.trackId === input.trackId).length;
            return attempts === 1 ? { status: 'retry' } : { status: 'rehydrated' };
        });
        mocks.captureRootIdentity.mockReturnValue('root-1');
        listener(installedRoot());
        documentOriginListener()('root');
        completeProjection();
        await flushSweep();
        expect(mocks.project).toHaveBeenCalledOnce();

        mocks.captureRootIdentity.mockReturnValue('root-2');
        listener(installedRoot(true));
        completeProjection();
        documentOriginListener()('root');
        await flushSweep();

        expect(mocks.retireWorklets).toHaveBeenCalledOnce();
        expect(mocks.project.mock.calls.map(([input]) => input)).toEqual([
            { mode: 'retired-crumbs', trackId: 'blocked', token },
            { mode: 'retired-crumbs', trackId: 'blocked', token },
        ]);
    });

    it('continues other current tracks when a projection throws and does not retry the thrown track', () => {
        const queued: Array<() => void> = [];
        const scheduler = vi
            .spyOn(globalThis, 'queueMicrotask')
            .mockImplementation((callback) => queued.push(callback));
        try {
            const listener = mocks.subscribeRoot.mock.calls.at(-1)?.[0];
            if (!listener) {
                throw new Error('Expected root listener');
            }
            mocks.retireWorklets.mockReturnValueOnce({
                token: Symbol('root'),
                trackIds: ['fault', 'healthy'],
                diagnostics: [],
            });
            mocks.project
                .mockImplementationOnce(() => {
                    throw new Error('uncertain');
                })
                .mockReturnValue({ status: 'rehydrated' });
            mocks.captureRootIdentity.mockReturnValue('root-1');
            listener(installedRoot());
            completeProjection();
            documentOriginListener()('root');
            const sweep = queued.shift();
            if (!sweep) {
                throw new Error('Expected queued sweep');
            }
            expect(sweep).toThrow('uncertain');
            expect(mocks.project.mock.calls.map(([input]) => input.trackId)).toEqual(['fault', 'healthy']);
            documentOriginListener()('root');
            queued.shift()?.();
            expect(mocks.project).toHaveBeenCalledTimes(2);
        } finally {
            scheduler.mockRestore();
        }
    });

    it('does not resume pending tracks after disposal', async () => {
        const listener = mocks.subscribeRoot.mock.calls.at(-1)?.[0];
        if (!listener) {
            throw new Error('Expected root listener');
        }
        mocks.captureRootIdentity.mockReturnValue('root-1');
        listener(installedRoot());
        completeProjection();
        documentOriginListener()('root');
        stop?.();
        stop = undefined;
        await flushSweep();
        expect(mocks.project).not.toHaveBeenCalled();
    });

    it('stops the old track loop when a new root installs during projection', async () => {
        const listener = mocks.subscribeRoot.mock.calls.at(-1)?.[0];
        if (!listener) {
            throw new Error('Expected root listener');
        }
        mocks.retireWorklets
            .mockReturnValueOnce({ token: Symbol('B'), trackIds: ['first', 'stale'], diagnostics: [] })
            .mockReturnValueOnce({ token: Symbol('C'), trackIds: ['new'], diagnostics: [] });
        mocks.project.mockImplementationOnce(() => {
            mocks.captureRootIdentity.mockReturnValue('root-C');
            listener(installedRoot());
            return { status: 'retry' };
        });
        mocks.captureRootIdentity.mockReturnValue('root-B');
        listener(installedRoot());
        documentOriginListener()('root');
        completeProjection();
        await flushSweep();
        expect(mocks.project.mock.calls.map(([input]) => input.trackId)).toEqual(['first']);
        completeProjection();
        documentOriginListener()('root');
        await flushSweep();
        expect(mocks.project.mock.calls.map(([input]) => input.trackId)).toEqual(['first', 'new']);
    });

    it('registers and disposes the live sample subscription', () => {
        expect(mocks.initSamplePush).toHaveBeenCalledExactlyOnceWith();
        const dispose = mocks.initSamplePush.mock.results.at(-1)?.value;
        if (!dispose) {
            throw new Error('Expected the live sample subscription disposer');
        }
        stop?.();
        stop = undefined;
        expect(dispose).toHaveBeenCalledExactlyOnceWith();
    });

    it('registers and disposes the project projection subscription', () => {
        expect(mocks.subscribeProjections).toHaveBeenCalledExactlyOnceWith(expect.any(Function));
        const dispose = mocks.subscribeProjections.mock.results.at(-1)?.value;
        if (!dispose) {
            throw new Error('Expected the project projection subscription disposer');
        }
        stop?.();
        stop = undefined;
        expect(dispose).toHaveBeenCalledExactlyOnceWith();
    });

    it('does not rehydrate retired Crumbs until the stores project after the new root installs', async () => {
        const listener = mocks.subscribeRoot.mock.calls.at(-1)?.[0];
        if (!listener) {
            throw new Error('Expected the root installation listener');
        }
        mocks.captureRootIdentity.mockReturnValue('root-1');
        listener(installedRoot());
        documentOriginListener()('root');
        await flushSweep();

        expect(mocks.crumbsSweep).toHaveBeenCalledOnce();
        expect(mocks.project).not.toHaveBeenCalled();

        completeProjection();
        await flushSweep();

        expect(mocks.crumbsSweep).toHaveBeenCalledTimes(2);
        expect(mocks.crumbsSweep.mock.invocationCallOrder[1]).toBeLessThan(mocks.project.mock.invocationCallOrder[0]!);
        expect(mocks.project).toHaveBeenCalledExactlyOnceWith({
            mode: 'retired-crumbs',
            trackId: 'track-1',
            token: expect.any(Symbol),
        });
    });

    it('requires a projection completed after the root install', async () => {
        const listener = mocks.subscribeRoot.mock.calls.at(-1)?.[0];
        if (!listener) {
            throw new Error('Expected the root installation listener');
        }
        completeProjection();
        mocks.captureRootIdentity.mockReturnValue('root-1');
        listener(installedRoot());
        documentOriginListener()('root');
        await flushSweep();

        expect(mocks.project).not.toHaveBeenCalled();

        completeProjection();
        await flushSweep();

        expect(mocks.project).toHaveBeenCalledExactlyOnceWith({
            mode: 'retired-crumbs',
            trackId: 'track-1',
            token: expect.any(Symbol),
        });
    });

    it('runs the sweeps on a bulk change that names no document', async () => {
        documentOriginListener()(undefined);
        await flushSweep();

        expect(mocks.toasterSweep).toHaveBeenCalledTimes(1);
        expect(mocks.crumbsSweep).toHaveBeenCalledTimes(1);
        expect(mocks.externalPluginSweep).toHaveBeenCalledTimes(1);
    });

    it('ignores a change to a document that backs no project store', async () => {
        documentOriginListener()('branch_snapshot_1');
        await flushSweep();

        expect(mocks.toasterSweep).not.toHaveBeenCalled();
        expect(mocks.levainSweep).not.toHaveBeenCalled();
        expect(mocks.crumbsSweep).not.toHaveBeenCalled();
        expect(mocks.grinderSweep).not.toHaveBeenCalled();
        expect(mocks.externalPluginSweep).not.toHaveBeenCalled();
    });

    it('coalesces a burst of notifications into one sweep', async () => {
        const listener = documentOriginListener();

        listener('root');
        listener('root');
        listener(undefined);
        await flushSweep();

        expect(mocks.toasterSweep).toHaveBeenCalledTimes(1);
        expect(mocks.crumbsSweep).toHaveBeenCalledTimes(1);
        expect(mocks.externalPluginSweep).toHaveBeenCalledTimes(1);
    });

    it('stops sweeping after the subscription is released', async () => {
        const listener = documentOriginListener();
        stop?.();
        stop = undefined;

        listener('root');
        await flushSweep();

        expect(mocks.toasterSweep).not.toHaveBeenCalled();
        expect(mocks.crumbsSweep).not.toHaveBeenCalled();
    });
});
