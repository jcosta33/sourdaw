import { beforeEach, describe, expect, it, vi } from 'vitest';

import { capturedNativePluginStateCache } from '../capturedNativePluginStateCache';
import { captureExternalPluginStates } from '../captureExternalPluginStates';
import { warnedExternalPluginCaptureRejections } from '../warnedExternalPluginCaptureRejections';

type MockDevice = {
    id: string;
    name: string;
    type: string;
    externalInstanceId?: string;
    externalStateChunk?: string;
    externalPluginId?: string;
    externalPluginPortableId?: string;
};

type BatchOptions = {
    authorizeFirstHandler?: () => string | null;
    shouldExecute?: () => boolean;
};

const tokens = {
    alpha: Object.freeze({ token: 'alpha' }),
    beta: Object.freeze({ token: 'beta' }),
    gamma: Object.freeze({ token: 'gamma' }),
};

const mocks = vi.hoisted(() => ({
    trackStore: { value: null as { tracks: { id: string; devices: MockDevice[] }[] } | null },
    executeAppActionBatch: vi.fn<(actions: unknown[], options?: BatchOptions) => Promise<{ status: string }>>(),
    captureProjectRevision: vi.fn<() => string>(),
    captureProjectMutationAuthorization: vi.fn<() => () => boolean>(),
    readExternalPluginStateForCapture: vi.fn<(instanceId: string) => Promise<unknown>>(),
    recordAcceptedExternalPluginState:
        vi.fn<(instanceId: string, stateChunk: string, authorityToken?: object) => void>(),
    hasUnresolvedExternalPluginRestoreFailure: vi.fn<(instanceId: string) => boolean>(),
    shouldWarnExternalPluginRestoreFailure: vi.fn<(instanceId: string) => boolean>(),
    notifyUser: vi.fn<(message: string, level?: 'info' | 'success' | 'warning' | 'error') => void>(),
    warn: vi.fn<(message: string) => void>(),
}));

vi.mock('#/modules/Arrangement/stores', () => ({ trackStore: mocks.trackStore }));
vi.mock('#/modules/Arrangement/useCases', () => ({
    isExternalPluginDeviceType: (deviceType: string) => deviceType === 'external-plugin',
}));
vi.mock('#/modules/Command/useCases', () => ({ executeAppActionBatch: mocks.executeAppActionBatch }));
vi.mock('#/modules/CrdtDocument/useCases', () => ({
    captureProjectRevision: mocks.captureProjectRevision,
    captureProjectMutationAuthorization: mocks.captureProjectMutationAuthorization,
}));
vi.mock('#/modules/PluginHost/useCases', () => ({
    captureExternalPluginAttachment: () => null,
    readExternalPluginStateForCapture: mocks.readExternalPluginStateForCapture,
    recordAcceptedExternalPluginState: mocks.recordAcceptedExternalPluginState,
    hasUnresolvedExternalPluginRestoreFailure: mocks.hasUnresolvedExternalPluginRestoreFailure,
    shouldWarnExternalPluginRestoreFailure: mocks.shouldWarnExternalPluginRestoreFailure,
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));
vi.mock('#/infra/logger/appLogger', () => ({ logger: { warn: mocks.warn } }));

function device(extra: Partial<MockDevice> = {}): MockDevice {
    return {
        id: 'd1',
        name: 'Serum',
        type: 'external-plugin',
        externalInstanceId: 'inst-1',
        ...extra,
    };
}

function setTrackDevices(devices: MockDevice[]): void {
    mocks.trackStore.value = { tracks: [{ id: 't1', devices }] };
}

function captured(stateChunk: string, authorityToken: object = tokens.alpha, isCurrent = () => true) {
    return { status: 'captured' as const, stateChunk, authorityToken, isCurrent };
}

const PORTABLE_ID = 'clap:com.vendor.reverb';

function capturedWithPortableId(stateChunk: string, portableId: string = PORTABLE_ID) {
    return { ...captured(stateChunk), portableId };
}

function dispatchedPayload(): unknown {
    const [actions] = mocks.executeAppActionBatch.mock.calls[0]!;
    return (actions[0] as { payload: unknown }).payload;
}

async function executeCommitted(_actions: unknown[], options?: BatchOptions): Promise<{ status: string }> {
    if (options?.shouldExecute && !options.shouldExecute()) {
        return { status: 'cancelled' };
    }
    const refusal = options?.authorizeFirstHandler?.();
    if (refusal) {
        return { status: 'rejected' };
    }
    if (options?.shouldExecute && !options.shouldExecute()) {
        return { status: 'failed' };
    }
    return { status: 'committed' };
}

describe('captureExternalPluginStates', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.trackStore.value = null;
        mocks.executeAppActionBatch.mockImplementation(executeCommitted);
        mocks.captureProjectRevision.mockReturnValue('revision-1');
        mocks.captureProjectMutationAuthorization.mockReturnValue(() => true);
        mocks.readExternalPluginStateForCapture.mockResolvedValue(captured('fresh'));
        mocks.hasUnresolvedExternalPluginRestoreFailure.mockReturnValue(false);
        mocks.shouldWarnExternalPluginRestoreFailure.mockReturnValue(false);
        capturedNativePluginStateCache.clear();
        warnedExternalPluginCaptureRejections.clear();
    });

    it('commits fresh host state with strict capture intent and bound authority callbacks', async () => {
        setTrackDevices([device({ externalStateChunk: 'original' })]);
        mocks.readExternalPluginStateForCapture.mockResolvedValue(captured('fresh'));

        await expect(captureExternalPluginStates()).resolves.toEqual({ rejectedPlugins: [] });

        expect(mocks.executeAppActionBatch).toHaveBeenCalledWith(
            [
                {
                    type: 'setExternalPluginState',
                    payload: {
                        intent: 'capture',
                        deviceId: 'd1',
                        stateChunk: 'fresh',
                        expectedInstanceId: 'inst-1',
                        expectedStateChunk: 'original',
                    },
                },
            ],
            expect.objectContaining({
                groupLabel: 'Capture plugin state',
                skipMacroRecording: true,
                authorizeFirstHandler: expect.any(Function),
                shouldExecute: expect.any(Function),
            })
        );
        expect(capturedNativePluginStateCache.get('inst-1')).toEqual({
            stateChunk: 'fresh',
            authorityToken: tokens.alpha,
        });
    });

    it.each(['not-loaded', 'empty', 'restore-pending'] as const)(
        'preserves without dispatch for %s',
        async (reason) => {
            setTrackDevices([device({ externalStateChunk: 'original' })]);
            mocks.readExternalPluginStateForCapture.mockResolvedValue({ status: 'preserve', reason });

            await expect(captureExternalPluginStates()).resolves.toEqual({ rejectedPlugins: [] });

            expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
            expect(capturedNativePluginStateCache).toHaveLength(0);
            expect(mocks.notifyUser).not.toHaveBeenCalled();
        }
    );

    // #6558: a loaded plugin whose read failed may hold edits the stored chunk lacks.
    it('reports a loaded plugin whose state could not be read, once per native generation', async () => {
        setTrackDevices([device({ externalStateChunk: 'original', externalPluginId: 'serum' })]);
        mocks.readExternalPluginStateForCapture.mockResolvedValue({
            status: 'unreadable',
            authorityToken: tokens.alpha,
        });

        await expect(captureExternalPluginStates()).resolves.toEqual({ rejectedPlugins: ['serum'] });
        await expect(captureExternalPluginStates()).resolves.toEqual({ rejectedPlugins: ['serum'] });

        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
        expect(capturedNativePluginStateCache).toHaveLength(0);
        expect(mocks.notifyUser).toHaveBeenCalledOnce();
        expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringContaining('serum'), 'warning');
    });

    it('warns once per restore-failure episode and never dispatches defaults', async () => {
        setTrackDevices([device({ externalStateChunk: 'original', externalPluginId: 'serum' })]);
        mocks.readExternalPluginStateForCapture.mockResolvedValue({ status: 'preserve', reason: 'restore-failed' });
        mocks.shouldWarnExternalPluginRestoreFailure.mockReturnValueOnce(true).mockReturnValue(false);

        await captureExternalPluginStates();
        await captureExternalPluginStates();

        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
        expect(mocks.notifyUser).toHaveBeenCalledTimes(1);
        expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringContaining('preserved'), 'warning');
    });

    it('seeds the tokenized cache on a store-equal read and avoids collaboration ping-pong', async () => {
        const current = device({ externalStateChunk: 'same' });
        setTrackDevices([current]);
        mocks.readExternalPluginStateForCapture.mockResolvedValue(captured('same'));

        await captureExternalPluginStates();
        expect(capturedNativePluginStateCache.get('inst-1')).toEqual({
            stateChunk: 'same',
            authorityToken: tokens.alpha,
        });

        current.externalStateChunk = 'peer-state';
        await captureExternalPluginStates();

        expect(mocks.readExternalPluginStateForCapture).toHaveBeenCalledTimes(2);
        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
    });

    it('does not inherit an accepted cache entry across a lifecycle token change', async () => {
        const current = device({ externalStateChunk: 'peer-state' });
        setTrackDevices([current]);
        capturedNativePluginStateCache.set('inst-1', { stateChunk: 'local-state', authorityToken: tokens.alpha });
        mocks.readExternalPluginStateForCapture.mockResolvedValue(captured('local-state', tokens.beta));

        await captureExternalPluginStates();

        expect(mocks.executeAppActionBatch).toHaveBeenCalledOnce();
        expect(capturedNativePluginStateCache.get('inst-1')).toEqual({
            stateChunk: 'local-state',
            authorityToken: tokens.beta,
        });
    });

    it('captures again when the local host state genuinely changes', async () => {
        const current = device();
        setTrackDevices([current]);
        mocks.readExternalPluginStateForCapture
            .mockResolvedValueOnce(captured('edit-a'))
            .mockResolvedValueOnce(captured('edit-b'));

        await captureExternalPluginStates();
        current.externalStateChunk = 'edit-a';
        await captureExternalPluginStates();

        expect(mocks.executeAppActionBatch).toHaveBeenCalledTimes(2);
        expect(mocks.executeAppActionBatch.mock.calls[1]?.[0]).toEqual([
            {
                type: 'setExternalPluginState',
                payload: {
                    intent: 'capture',
                    deviceId: 'd1',
                    stateChunk: 'edit-b',
                    expectedInstanceId: 'inst-1',
                    expectedStateChunk: 'edit-a',
                },
            },
        ]);
    });

    it.each([
        ['is missing', {}],
        ['differs', { externalPluginPortableId: 'clap:com.vendor.old-reverb' }],
    ])('writes the portable id with an unchanged chunk when the device value %s', async (_case, stored) => {
        setTrackDevices([device({ externalStateChunk: 'same', ...stored })]);
        mocks.readExternalPluginStateForCapture.mockResolvedValue(capturedWithPortableId('same'));

        await captureExternalPluginStates();

        expect(dispatchedPayload()).toEqual({
            intent: 'capture',
            deviceId: 'd1',
            stateChunk: 'same',
            expectedInstanceId: 'inst-1',
            expectedStateChunk: 'same',
            portableId: PORTABLE_ID,
        });
    });

    it('writes nothing when the chunk and portable id are already stored', async () => {
        setTrackDevices([device({ externalStateChunk: 'same', externalPluginPortableId: PORTABLE_ID })]);
        mocks.readExternalPluginStateForCapture.mockResolvedValue(capturedWithPortableId('same'));

        await captureExternalPluginStates();
        await captureExternalPluginStates();

        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
    });

    it('writes a missing portable id although this chunk was already accepted', async () => {
        setTrackDevices([device({ externalStateChunk: 'same' })]);
        capturedNativePluginStateCache.set('inst-1', { stateChunk: 'same', authorityToken: tokens.alpha });
        mocks.readExternalPluginStateForCapture.mockResolvedValue(capturedWithPortableId('same'));

        await captureExternalPluginStates();

        expect(mocks.executeAppActionBatch).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['another portable id', 'clap:com.vendor.other-reverb'],
        ['no portable id', undefined],
    ])(
        'keeps a peer chunk with %s when the local state is unchanged since it was accepted',
        async (_case, peerPortableId) => {
            const current = device({ externalStateChunk: 'local', externalPluginPortableId: PORTABLE_ID });
            setTrackDevices([current]);
            mocks.readExternalPluginStateForCapture.mockResolvedValue(capturedWithPortableId('local'));
            await captureExternalPluginStates();

            current.externalStateChunk = 'peer-state';
            current.externalPluginPortableId = peerPortableId;
            await captureExternalPluginStates();

            expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
        }
    );

    it('commits a changed local state with the loaded portable id over a peer chunk and id', async () => {
        const current = device({ externalStateChunk: 'local', externalPluginPortableId: PORTABLE_ID });
        setTrackDevices([current]);
        mocks.readExternalPluginStateForCapture.mockResolvedValue(capturedWithPortableId('local'));
        await captureExternalPluginStates();

        current.externalStateChunk = 'peer-state';
        current.externalPluginPortableId = 'clap:com.vendor.other-reverb';
        mocks.readExternalPluginStateForCapture.mockResolvedValue(capturedWithPortableId('local-edit'));
        await captureExternalPluginStates();

        expect(mocks.executeAppActionBatch).toHaveBeenCalledTimes(1);
        expect(dispatchedPayload()).toEqual({
            intent: 'capture',
            deviceId: 'd1',
            stateChunk: 'local-edit',
            expectedInstanceId: 'inst-1',
            expectedStateChunk: 'peer-state',
            portableId: PORTABLE_ID,
        });
    });

    // What this session did before the save under test. "Accepted" is this copy's state 'local'.
    const NEW = 'not accepted, no write yet';
    const SEEN = 'accepted by reading it stored';
    const WRITTEN = 'accepted by an accepted write';
    const ID_REFUSED = 'accepted, its id-only write refused';
    const STATE_REFUSED = 'not accepted, its state write refused';
    // The stored state against what the host returns now.
    const SAME = 'stored state equals the host';
    const EDITED = 'the local host changed';
    const PEER = 'a peer changed the stored state';
    const NO_ID = 'id missing';
    const OWN_ID = 'same id';
    const OTHER_ID = 'another id';
    const NOTHING = 'writes nothing';
    const LOCAL = 'writes local';
    const EDIT = 'writes the local edit';

    const earlierSaves = {
        [NEW]: null,
        [SEEN]: { stored: 'local', portableId: PORTABLE_ID, status: 'committed' },
        [WRITTEN]: { stored: 'before', portableId: PORTABLE_ID, status: 'committed' },
        [ID_REFUSED]: { stored: 'local', portableId: undefined, status: 'rejected' },
        [STATE_REFUSED]: { stored: 'before', portableId: PORTABLE_ID, status: 'rejected' },
    };
    const states = {
        [SAME]: { stored: 'local', host: 'local' },
        [EDITED]: { stored: 'local', host: 'local-edit' },
        [PEER]: { stored: 'peer-state', host: 'local' },
    };
    const storedIds = { [NO_ID]: undefined, [OWN_ID]: PORTABLE_ID, [OTHER_ID]: 'clap:com.vendor.other-reverb' };
    const writtenChunks = { [NOTHING]: [], [LOCAL]: ['local'], [EDIT]: ['local-edit'] };

    it.each<[keyof typeof earlierSaves, keyof typeof states, keyof typeof storedIds, keyof typeof writtenChunks]>([
        [NEW, SAME, NO_ID, LOCAL],
        [NEW, SAME, OWN_ID, NOTHING],
        [NEW, SAME, OTHER_ID, LOCAL],
        [NEW, EDITED, NO_ID, EDIT],
        [NEW, EDITED, OWN_ID, EDIT],
        [NEW, EDITED, OTHER_ID, EDIT],
        [NEW, PEER, NO_ID, LOCAL],
        [NEW, PEER, OWN_ID, LOCAL],
        [NEW, PEER, OTHER_ID, LOCAL],
        [SEEN, SAME, NO_ID, LOCAL],
        [SEEN, SAME, OWN_ID, NOTHING],
        [SEEN, SAME, OTHER_ID, LOCAL],
        [SEEN, EDITED, NO_ID, EDIT],
        [SEEN, EDITED, OWN_ID, EDIT],
        [SEEN, EDITED, OTHER_ID, EDIT],
        [SEEN, PEER, NO_ID, NOTHING],
        [SEEN, PEER, OWN_ID, NOTHING],
        [SEEN, PEER, OTHER_ID, NOTHING],
        [WRITTEN, SAME, NO_ID, LOCAL],
        [WRITTEN, SAME, OWN_ID, NOTHING],
        [WRITTEN, SAME, OTHER_ID, LOCAL],
        [WRITTEN, EDITED, NO_ID, EDIT],
        [WRITTEN, EDITED, OWN_ID, EDIT],
        [WRITTEN, EDITED, OTHER_ID, EDIT],
        [WRITTEN, PEER, NO_ID, NOTHING],
        [WRITTEN, PEER, OWN_ID, NOTHING],
        [WRITTEN, PEER, OTHER_ID, NOTHING],
        [ID_REFUSED, SAME, NO_ID, LOCAL],
        [ID_REFUSED, SAME, OWN_ID, NOTHING],
        [ID_REFUSED, SAME, OTHER_ID, LOCAL],
        [ID_REFUSED, EDITED, NO_ID, EDIT],
        [ID_REFUSED, EDITED, OWN_ID, EDIT],
        [ID_REFUSED, EDITED, OTHER_ID, EDIT],
        [ID_REFUSED, PEER, NO_ID, NOTHING],
        [ID_REFUSED, PEER, OWN_ID, NOTHING],
        [ID_REFUSED, PEER, OTHER_ID, NOTHING],
        [STATE_REFUSED, SAME, NO_ID, LOCAL],
        [STATE_REFUSED, SAME, OWN_ID, NOTHING],
        [STATE_REFUSED, SAME, OTHER_ID, LOCAL],
        [STATE_REFUSED, EDITED, NO_ID, EDIT],
        [STATE_REFUSED, EDITED, OWN_ID, EDIT],
        [STATE_REFUSED, EDITED, OTHER_ID, EDIT],
        [STATE_REFUSED, PEER, NO_ID, LOCAL],
        [STATE_REFUSED, PEER, OWN_ID, LOCAL],
        [STATE_REFUSED, PEER, OTHER_ID, LOCAL],
    ])('%s; %s; %s: %s', async (history, state, storedId, outcome) => {
        const earlier = earlierSaves[history];
        const current = device();
        setTrackDevices([current]);
        if (earlier) {
            current.externalStateChunk = earlier.stored;
            current.externalPluginPortableId = earlier.portableId;
            mocks.readExternalPluginStateForCapture.mockResolvedValue(capturedWithPortableId('local'));
            mocks.executeAppActionBatch.mockResolvedValueOnce({ status: earlier.status });
            await captureExternalPluginStates();
            mocks.executeAppActionBatch.mockReset();
            mocks.executeAppActionBatch.mockImplementation(executeCommitted);
        }
        const { stored, host } = states[state];
        current.externalStateChunk = stored;
        current.externalPluginPortableId = storedIds[storedId];
        mocks.readExternalPluginStateForCapture.mockResolvedValue(capturedWithPortableId(host));

        await captureExternalPluginStates();

        expect(mocks.executeAppActionBatch.mock.calls.map(([actions]) => actions)).toEqual(
            writtenChunks[outcome].map((stateChunk) => [
                {
                    type: 'setExternalPluginState',
                    payload: {
                        intent: 'capture',
                        deviceId: 'd1',
                        stateChunk,
                        expectedInstanceId: 'inst-1',
                        expectedStateChunk: stored,
                        portableId: PORTABLE_ID,
                    },
                },
            ])
        );
    });

    it('logs a refused id-only write without reporting it, and tries the id again on the next save', async () => {
        setTrackDevices([device({ externalPluginId: 'serum', externalStateChunk: 'local' })]);
        mocks.readExternalPluginStateForCapture.mockResolvedValue(capturedWithPortableId('local'));
        mocks.executeAppActionBatch.mockResolvedValue({ status: 'rejected' });

        await expect(captureExternalPluginStates()).resolves.toEqual({ rejectedPlugins: [] });
        await expect(captureExternalPluginStates()).resolves.toEqual({ rejectedPlugins: [] });

        expect(mocks.executeAppActionBatch).toHaveBeenCalledTimes(2);
        expect(mocks.notifyUser).not.toHaveBeenCalled();
        expect(mocks.warn).toHaveBeenCalledWith('Plugin id write for device d1 was not accepted: rejected.');
    });

    it('still reports a refused write of a changed chunk', async () => {
        setTrackDevices([device({ externalPluginId: 'serum', externalStateChunk: 'before' })]);
        mocks.readExternalPluginStateForCapture.mockResolvedValue(capturedWithPortableId('local'));
        mocks.executeAppActionBatch.mockResolvedValue({ status: 'rejected' });

        await expect(captureExternalPluginStates()).resolves.toEqual({ rejectedPlugins: ['serum'] });

        expect(mocks.notifyUser).toHaveBeenCalledOnce();
    });

    it.each(['committed', 'committed-with-warning', 'ambiguous'])(
        'accepts %s as published project truth',
        async (status) => {
            setTrackDevices([device()]);
            mocks.executeAppActionBatch.mockResolvedValue({ status });

            await expect(captureExternalPluginStates()).resolves.toEqual({ rejectedPlugins: [] });

            expect(capturedNativePluginStateCache.get('inst-1')).toEqual({
                stateChunk: 'fresh',
                authorityToken: tokens.alpha,
            });
            expect(mocks.notifyUser).not.toHaveBeenCalled();
        }
    );

    it.each(['no-op', 'conflicted', 'rejected', 'cancelled', 'failed'])(
        'keeps cache stale and reports %s as rejected',
        async (status) => {
            setTrackDevices([device({ externalPluginId: 'serum' })]);
            mocks.executeAppActionBatch.mockResolvedValue({ status });

            await expect(captureExternalPluginStates()).resolves.toEqual({ rejectedPlugins: ['serum'] });

            expect(capturedNativePluginStateCache).toHaveLength(0);
            expect(mocks.notifyUser).toHaveBeenCalledTimes(1);
        }
    );

    it('reclassifies a nonaccepted commit as restore preservation when a marker appeared', async () => {
        setTrackDevices([device({ externalPluginId: 'serum', externalStateChunk: 'original' })]);
        mocks.executeAppActionBatch.mockResolvedValue({ status: 'failed' });
        mocks.hasUnresolvedExternalPluginRestoreFailure.mockReturnValue(true);
        mocks.shouldWarnExternalPluginRestoreFailure.mockReturnValue(true);

        await expect(captureExternalPluginStates()).resolves.toEqual({ rejectedPlugins: [] });

        expect(capturedNativePluginStateCache).toHaveLength(0);
        expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringContaining('preserved'), 'warning');
    });

    it('suppresses rejection warnings for one token and warns for a new generation', async () => {
        setTrackDevices([device({ externalPluginId: 'serum' })]);
        mocks.executeAppActionBatch.mockResolvedValue({ status: 'failed' });

        await captureExternalPluginStates();
        await captureExternalPluginStates();
        expect(mocks.notifyUser).toHaveBeenCalledTimes(1);

        mocks.readExternalPluginStateForCapture.mockResolvedValue(captured('fresh', tokens.beta));
        await captureExternalPluginStates();
        expect(mocks.notifyUser).toHaveBeenCalledTimes(2);

        mocks.executeAppActionBatch.mockResolvedValue({ status: 'committed' });
        mocks.readExternalPluginStateForCapture.mockResolvedValue(captured('accepted', tokens.beta));
        await captureExternalPluginStates();

        mocks.executeAppActionBatch.mockResolvedValue({ status: 'failed' });
        mocks.readExternalPluginStateForCapture.mockResolvedValue(captured('later', tokens.beta));
        await captureExternalPluginStates();
        expect(mocks.notifyUser).toHaveBeenCalledTimes(3);
    });

    it('keys a stale-read warning to the current token without accepting bytes', async () => {
        setTrackDevices([device({ externalPluginId: 'serum' })]);
        mocks.readExternalPluginStateForCapture.mockResolvedValue({
            status: 'stale',
            authorityToken: tokens.gamma,
        });

        await captureExternalPluginStates();
        await captureExternalPluginStates();

        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
        expect(capturedNativePluginStateCache).toHaveLength(0);
        expect(mocks.notifyUser).toHaveBeenCalledTimes(1);
    });

    it('rejects when the project revision changes while the host read is pending', async () => {
        setTrackDevices([device({ externalPluginId: 'serum' })]);
        mocks.captureProjectRevision.mockReturnValueOnce('revision-1').mockReturnValue('revision-2');

        await expect(captureExternalPluginStates()).resolves.toEqual({ rejectedPlugins: ['serum'] });

        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
        expect(capturedNativePluginStateCache).toHaveLength(0);
    });

    it('rejects when the exact device witness changes before dispatch', async () => {
        const current = device({ externalPluginId: 'serum', externalStateChunk: 'original' });
        setTrackDevices([current]);
        mocks.readExternalPluginStateForCapture.mockImplementation(async () => {
            current.externalInstanceId = 'replacement-instance';
            return captured('fresh');
        });

        await expect(captureExternalPluginStates()).resolves.toEqual({ rejectedPlugins: ['serum'] });

        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
    });

    it('keeps the cache stale when bound mutation authority is revoked at final execution', async () => {
        setTrackDevices([device({ externalPluginId: 'serum' })]);
        let checks = 0;
        mocks.captureProjectMutationAuthorization.mockReturnValue(() => {
            checks += 1;
            return checks < 2;
        });

        await expect(captureExternalPluginStates()).resolves.toEqual({ rejectedPlugins: ['serum'] });

        expect(mocks.executeAppActionBatch).toHaveBeenCalledOnce();
        expect(capturedNativePluginStateCache).toHaveLength(0);
    });

    it('records the accepted baseline in PluginHost on committed and store-equal reads', async () => {
        setTrackDevices([device({ externalStateChunk: 'original' })]);
        mocks.readExternalPluginStateForCapture.mockResolvedValueOnce(captured('fresh'));
        await captureExternalPluginStates();

        expect(mocks.recordAcceptedExternalPluginState).toHaveBeenCalledWith('inst-1', 'fresh', tokens.alpha);

        mocks.recordAcceptedExternalPluginState.mockClear();
        setTrackDevices([device({ externalStateChunk: 'same' })]);
        mocks.readExternalPluginStateForCapture.mockResolvedValueOnce(captured('same'));
        await captureExternalPluginStates();

        expect(mocks.recordAcceptedExternalPluginState).toHaveBeenCalledWith('inst-1', 'same', tokens.alpha);
    });

    it('keeps a collaborator chunk when PluginHost acceptedStateChunk matches the live host even with an empty cache', async () => {
        setTrackDevices([device({ externalStateChunk: 'peer-state' })]);
        mocks.readExternalPluginStateForCapture.mockResolvedValueOnce({
            ...captured('s0', tokens.alpha),
            acceptedStateChunk: 's0',
        });

        await expect(captureExternalPluginStates()).resolves.toEqual({ rejectedPlugins: [] });
        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
    });

    it('ignores built-ins, missing instance ids, and a missing live project', async () => {
        setTrackDevices([
            device({ id: 'builtin', type: 'builtin-synth', externalInstanceId: undefined }),
            device({ id: 'no-instance', externalInstanceId: undefined }),
        ]);
        await expect(captureExternalPluginStates()).resolves.toEqual({ rejectedPlugins: [] });

        mocks.trackStore.value = null;
        await expect(captureExternalPluginStates()).resolves.toEqual({ rejectedPlugins: [] });

        expect(mocks.readExternalPluginStateForCapture).not.toHaveBeenCalled();
        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
    });
});
