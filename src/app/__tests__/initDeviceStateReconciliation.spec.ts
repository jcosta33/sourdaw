import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    subscribe: vi.fn((_listener: (docId?: string, hint?: { readonly localSlots: readonly string[] }) => void) =>
        vi.fn()
    ),
    subscribeRoot: vi.fn((_listener: () => void) => vi.fn()),
    retire: vi.fn(),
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

vi.mock('#/modules/Arrangement/useCases', () => ({
    reconcileExternalPluginStatesFromProject: mocks.externalPluginSweep,
}));

vi.mock('#/modules/CrdtDocument/useCases', () => ({
    DOC_PREFIX_ROOT: 'root',
    subscribeToCrdtChanges: mocks.subscribe,
    subscribeToActiveRootInstallations: mocks.subscribeRoot,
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

describe('initDeviceStateReconciliation', () => {
    let stop: (() => void) | undefined;

    beforeEach(() => {
        vi.clearAllMocks();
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
        expect(mocks.captureRootIdentity).toHaveBeenCalledOnce();
        const dispose = mocks.configureSampleAccess.mock.results.at(-1)?.value;
        if (!dispose) {
            throw new Error('Expected the sample access disposer');
        }
        stop?.();
        stop = undefined;
        expect(dispose).toHaveBeenCalledExactlyOnceWith();
    });

    it('retires sessions once per new root and disposes the installation listener', () => {
        const listener = mocks.subscribeRoot.mock.calls.at(-1)?.[0];
        const dispose = mocks.subscribeRoot.mock.results.at(-1)?.value;
        if (!listener || !dispose) {
            throw new Error('Expected the root installation subscription');
        }
        listener();
        expect(mocks.retire).not.toHaveBeenCalled();
        mocks.captureRootIdentity.mockReturnValue('root-1');
        listener();
        listener();
        expect(mocks.retire).toHaveBeenCalledOnce();
        stop?.();
        stop = undefined;
        expect(dispose).toHaveBeenCalledOnce();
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
