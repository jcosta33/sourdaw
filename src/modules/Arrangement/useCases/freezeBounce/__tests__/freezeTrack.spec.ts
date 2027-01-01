import { describe, it, expect, vi, beforeEach } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import {
    cacheAudioBuffer,
    clearReportedLatency,
    getCompensationDelay,
    reportLatency,
} from '#/modules/AudioEngine/useCases';
import { executeAppAction } from '#/modules/Command/useCases';
import { projectStore } from '#/modules/Project/stores';
import { FREEZE_BAKE_VERSION } from '#/utils/frozenBufferTail';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { createTrack } from '../../../models/Track';
import { updateTrack } from '../../../repositories/track/updateTrack';
import { trackStore } from '../../../stores/trackStore';
import { activeFreezeTasks, freezeTrack } from '../freezeTrack';
import { renderTrackOffline } from '../renderOffline';

vi.mock('../../../repositories/track/updateTrack', () => ({
    updateTrack: vi.fn(),
}));

// The unit subject owns preparation of the typed failure settlement. The
// connected handler spec exercises its real dispatch, storage and history.
vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeAppAction: vi.fn(async () => undefined),
}));

vi.mock('../digestFreezePrintInput', () => ({
    digestFreezePrintInput: vi.fn().mockReturnValue('mock-hash'),
}));

vi.mock('../renderOffline', () => ({
    renderTrackOffline: vi.fn(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

// Only the two I/O helpers are replaced. `getDeviceChainTailSeconds` runs for
// real: freeze's tail is meant to be the declarations' answer, and a stub would
// let this file agree with a freeze that had stopped consulting them.
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    cacheAudioBuffer: vi.fn(),
    getCompensationDelay: vi.fn(() => 0),
}));

const transportMock = vi.hoisted(() => ({ value: null as { tempo: number } | null }));
vi.mock('#/modules/Transport/stores', async (importOriginal) => ({
    ...(await importOriginal<any>()),
    transportStore: {
        get value() {
            return transportMock.value;
        },
    },
}));

describe('freezeTrack', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(updateTrack).mockImplementation((trackId, updater) => {
            const state = trackStore.value;
            if (state) {
                trackStore.set({
                    ...state,
                    tracks: state.tracks.map((track) => (track.id === trackId ? updater(track) : track)),
                });
            }
        });
        trackStore.set({ tracks: [], selectedTrackId: null });
        transportMock.value = null;
        activeFreezeTasks.clear();
        vi.useFakeTimers();
        vi.setSystemTime(1234567890);
    });

    it('does nothing if store state is missing', async () => {
        trackStore.set(null);
        const didWrite = await freezeTrack('t1');
        expect(updateTrack).not.toHaveBeenCalled();
        expect(didWrite).toBe(false);
    });

    it('does nothing if track is not found', async () => {
        trackStore.set({ tracks: [], selectedTrackId: null });
        const didWrite = await freezeTrack('t1');
        expect(updateTrack).not.toHaveBeenCalled();
        expect(didWrite).toBe(false);
    });

    it('refuses a bus before starting a render or changing its freeze state', async () => {
        const bus = createTrack({ id: 'bus-1', kind: 'bus', name: 'Bus' });
        trackStore.set({ tracks: [bus], selectedTrackId: bus.id });

        await expect(freezeTrack(bus.id)).resolves.toBe(false);
        expect(trackStore.value?.tracks).toEqual([bus]);
        expect(updateTrack).not.toHaveBeenCalled();
        expect(renderTrackOffline).not.toHaveBeenCalled();
    });

    it('does nothing if track is already frozen', async () => {
        trackStore.set({
            tracks: [{ id: 't1', sends: [], midiFx: [], freezeState: { status: 'frozen' } } as any],
            selectedTrackId: null,
        });
        const didWrite = await freezeTrack('t1');
        expect(updateTrack).not.toHaveBeenCalled();
        expect(didWrite).toBe(false);
    });

    it('should freeze the track successfully', async () => {
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    sends: [],
                    midiFx: [],
                    kind: 'audio',
                    clips: [{ startBeat: 2, endBeat: 6 }],
                    devices: [],
                    freezeState: { status: 'unfrozen' },
                } as any,
            ],
            selectedTrackId: null,
        });

        const renderedBuffer: AudioBuffer = {
            copyFromChannel: vi.fn(),
            copyToChannel: vi.fn(),
            duration: 1,
            getChannelData: vi.fn(() => new Float32Array(44100)),
            sampleRate: 44100,
            length: 44100,
            numberOfChannels: 2,
        };
        const project = projectStore.value;
        if (!project) {
            throw new Error('Expected project fixture');
        }
        const expectedBufferId = 'freeze-t1-1234567890';

        vi.mocked(renderTrackOffline).mockResolvedValue(renderedBuffer);

        const didWrite = await freezeTrack('t1');

        expect(updateTrack).toHaveBeenCalledTimes(2);

        // First call: sets status to 'freezing'
        const freezingCall = vi.mocked(updateTrack).mock.calls[0];
        if (!freezingCall) {
            throw new Error('expected first updateTrack call');
        }
        const storedTrack = trackStore.value!.tracks[0];
        if (!storedTrack) {
            throw new Error('expected track in store');
        }
        const freezingTrack = freezingCall[1](storedTrack);
        expect(freezingTrack.freezeState.status).toBe('freezing');
        expect(freezingTrack.freezeState.renderProgress).toBe(0);

        // Second call: sets status to 'frozen'
        const frozenCall = vi.mocked(updateTrack).mock.calls[1];
        if (!frozenCall) {
            throw new Error('expected second updateTrack call');
        }
        const frozenTrack = frozenCall[1](storedTrack);

        expect(frozenTrack.frozen).toBe(true);
        expect(frozenTrack.frozenBufferId).toBe(expectedBufferId);
        expect(frozenTrack.freezeState).toEqual({
            status: 'frozen',
            freezeId: expectedBufferId,
            frozenBufferId: expectedBufferId,
            sourceContentHash: 'mock-hash',
            compensationSeconds: 0,
            renderSettings: {
                sampleRate: 44100,
                bitDepth: 32,
                channelCount: 2,
                // No devices, so nothing declares a tail and nothing rings past
                // the content. The old heuristic reserved 4 beats here anyway.
                tailLengthSeconds: 0,
                printedLatencySeconds: 0,
                bakeVersion: FREEZE_BAKE_VERSION,
            },
            renderedAt: 1234567890,
        });

        expect(cacheAudioBuffer).toHaveBeenCalledWith({
            buffer: renderedBuffer,
            bufferId: expectedBufferId,
            freezeProjectId: project.createdAt,
        });
        // The region is the clip bounds; the tail travels as seconds beside it.
        expect(renderTrackOffline).toHaveBeenCalledWith(
            expect.any(Object),
            2,
            6,
            expect.objectContaining({ tailSeconds: 0, targetMixer: 'keepLive' })
        );
        expect(didWrite).toBe(true);
    });

    it('keeps outgoing sends live during freeze by excluding send-return buses and passing includeSends: false', async () => {
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    kind: 'audio',
                    clips: [{ startBeat: 0, endBeat: 4 }],
                    devices: [],
                    midiFx: [],
                    sends: [{ busId: 'bus-1', level: 0.5, preFader: false }],
                    outputId: 'master',
                    freezeState: { status: 'unfrozen' },
                } as any,
                {
                    id: 'bus-1',
                    kind: 'bus',
                    clips: [],
                    devices: [],
                    midiFx: [],
                    sends: [],
                    outputId: 'master',
                    freezeState: { status: 'unfrozen' },
                } as any,
            ],
            selectedTrackId: null,
        });
        vi.mocked(renderTrackOffline).mockResolvedValue({
            sampleRate: 44100,
            numberOfChannels: 2,
            getChannelData: () => new Float32Array(44100),
            length: 44100,
            duration: 1,
            copyFromChannel: vi.fn(),
            copyToChannel: vi.fn(),
        });

        await freezeTrack('t1');

        const options = vi.mocked(renderTrackOffline).mock.calls.at(-1)?.[3];
        expect(options).toEqual(expect.objectContaining({ targetMixer: 'keepLive', includeSends: false }));
        expect(options?.captured?.subgraph.printTrackIds).toEqual([]);
        expect(options?.captured?.subgraph.renderTracks.map((track) => track.id)).not.toContain('bus-1');
    });

    it("has the render reach as far past the clips as its print's delay, and records the render's figure as the buffer's tail", async () => {
        // The live strip reports 250 ms, a figure that can be stale (a latent device reports while it
        // loads). The render resolves the delay its print carries from the devices' own parameters
        // and reports 100 ms; the take's tail is that figure, never the live one.
        reportLatency('deep-device', 250);
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    sends: [],
                    kind: 'audio',
                    outputId: 'master',
                    clips: [{ startBeat: 2, endBeat: 6 }],
                    devices: [],
                    midiFx: [],
                    freezeState: { status: 'unfrozen' },
                } as any,
                {
                    id: 'deep',
                    sends: [],
                    kind: 'audio',
                    outputId: 'master',
                    clips: [],
                    devices: [{ id: 'deep-device', type: 'knead', bypassed: false }],
                    midiFx: [],
                    freezeState: { status: 'unfrozen' },
                } as any,
            ],
            selectedTrackId: null,
        });
        vi.mocked(renderTrackOffline).mockImplementation(async (_track, _start, _end, options) => {
            options?.onScheduled?.({
                scheduledNotes: 0,
                scheduledBuffers: [],
                withheldDeviceTypes: [],
                printedLatencySeconds: 0.1,
            });
            return {
                copyFromChannel: vi.fn(),
                copyToChannel: vi.fn(),
                duration: 1,
                getChannelData: vi.fn(() => new Float32Array(44100)),
                sampleRate: 44100,
                length: 44100,
                numberOfChannels: 2,
            };
        });

        try {
            await freezeTrack('t1');

            const options = vi.mocked(renderTrackOffline).mock.calls.at(-1)?.[3];
            expect(options?.tailSeconds).toBe(0);
            expect(options?.extendByPrintedLatency).toBe(true);
            // The delay stays at the buffer's head, which replay and the pin depend on.
            expect(options?.cropPrintedLatency).toBeFalsy();
            const frozen = vi.mocked(updateTrack).mock.calls.at(-1)![1](trackStore.value!.tracks[0]!).freezeState;
            expect(frozen.renderSettings?.tailLengthSeconds).toBe(0.1);
            expect(frozen.renderSettings?.printedLatencySeconds).toBe(0.1);
            expect(frozen.compensationSeconds).toBe(0);
        } finally {
            clearReportedLatency('deep-device');
        }
    });

    it('does not publish a completed render after another project becomes active', async () => {
        const projectA = projectStore.value;
        if (!projectA) {
            throw new Error('Expected project fixture');
        }
        projectStore.set({ ...projectA, createdAt: 100 });
        trackStore.set({
            tracks: [
                {
                    id: 'shared-track',
                    sends: [],
                    midiFx: [],
                    kind: 'audio',
                    clips: [{ startBeat: 0, endBeat: 4 }],
                    devices: [],
                    freezeState: { status: 'unfrozen' },
                } as any,
            ],
            selectedTrackId: null,
        });

        let resolveRender: ((buffer: AudioBuffer) => void) | undefined;
        vi.mocked(renderTrackOffline).mockReturnValue(
            new Promise((resolve) => {
                resolveRender = resolve;
            })
        );
        const pendingFreeze = freezeTrack('shared-track');
        await vi.waitFor(() => {
            expect(renderTrackOffline).toHaveBeenCalledTimes(1);
        });

        const projectBTrack = createTrack({ id: 'shared-track', kind: 'audio', name: 'Project B track' });
        projectStore.set({ ...projectA, createdAt: 200 });
        trackStore.set({ tracks: [projectBTrack], selectedTrackId: 'shared-track' });
        const writesBeforeProjectSwitch = vi.mocked(updateTrack).mock.calls.length;
        const renderedBuffer: AudioBuffer = {
            copyFromChannel: vi.fn(),
            copyToChannel: vi.fn(),
            duration: 1 / 44_100,
            getChannelData: () => new Float32Array([0.5]),
            length: 1,
            sampleRate: 44_100,
            numberOfChannels: 1,
        };
        resolveRender?.(renderedBuffer);

        await expect(pendingFreeze).resolves.toBe(false);
        expect(cacheAudioBuffer).not.toHaveBeenCalled();
        expect(updateTrack).toHaveBeenCalledTimes(writesBeforeProjectSwitch);
        expect(trackStore.value).toEqual({ tracks: [projectBTrack], selectedTrackId: 'shared-track' });
    });

    it('pins the freeze-time delay compensation onto the freeze state', async () => {
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    sends: [],
                    midiFx: [],
                    kind: 'audio',
                    clips: [{ startBeat: 0, endBeat: 4 }],
                    devices: [],
                    freezeState: { status: 'unfrozen' },
                } as any,
            ],
            selectedTrackId: null,
        });
        // Print already bakes live PDC into clip placement. With nothing to omit,
        // live and omitted are equal, so the pin is zero — not the live figure.
        vi.mocked(getCompensationDelay).mockReturnValue(0.032);
        vi.mocked(renderTrackOffline).mockResolvedValue({
            sampleRate: 44100,
            numberOfChannels: 2,
        } as any);

        await freezeTrack('t1');

        const frozenCall = vi.mocked(updateTrack).mock.calls[1];
        if (!frozenCall) {
            throw new Error('expected second updateTrack call');
        }
        const storedTrack = trackStore.value!.tracks[0]!;
        expect(frozenCall[1](storedTrack).freezeState.compensationSeconds).toBe(0);
        expect(getCompensationDelay).toHaveBeenCalled();
        expect(
            vi.mocked(getCompensationDelay).mock.calls.some((call) => {
                const omitArg = call[1];
                return omitArg === undefined || (Array.isArray(omitArg) && omitArg.length === 0);
            })
        ).toBe(true);
    });

    it('pins compensation omitting a non-bypassed external-plugin even when the print withholds nothing', async () => {
        // Live `buildDeviceChain` degrades `external-plugin` with `continue` and an
        // empty entries list — it never sets `releaseWithheld`, so the offline
        // tally's withheld list stays empty. When this track is session max,
        // live is 0 and omitted is L — pin L (issue #2908).
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    sends: [],
                    midiFx: [],
                    kind: 'audio',
                    clips: [{ startBeat: 0, endBeat: 4 }],
                    devices: [
                        {
                            id: 'dev-native',
                            name: 'Plugin',
                            type: 'external-plugin',
                            bypassed: false,
                            parameterValues: {},
                        },
                    ],
                    freezeState: { status: 'unfrozen' },
                } as any,
            ],
            selectedTrackId: null,
        });
        vi.mocked(getCompensationDelay).mockImplementation((_trackId, omitDeviceTypes) => {
            if (omitDeviceTypes?.includes('external-plugin')) {
                return 0.048;
            }
            return 0;
        });
        // Real degrade: no withheld types, and onScheduled may be omitted entirely.
        vi.mocked(renderTrackOffline).mockResolvedValue({
            sampleRate: 44100,
            numberOfChannels: 2,
            getChannelData: () => new Float32Array([0.5]),
            length: 1,
            duration: 1 / 44100,
            copyFromChannel: vi.fn(),
            copyToChannel: vi.fn(),
        });

        await freezeTrack('t1');

        const frozenCall = vi.mocked(updateTrack).mock.calls[1];
        if (!frozenCall) {
            throw new Error('expected second updateTrack call');
        }
        const storedTrack = trackStore.value!.tracks[0]!;
        expect(frozenCall[1](storedTrack).freezeState.compensationSeconds).toBe(0.048);
        const omitCall = vi.mocked(getCompensationDelay).mock.calls.find((call) => {
            const omitArg = call[1];
            return Array.isArray(omitArg) && omitArg.includes('external-plugin');
        });
        expect(omitCall).toBeDefined();
    });

    it('pins only the unprinted residual when another track owns session max PDC', async () => {
        // Guitar external-plugin 10ms beside a 50ms linear-phase neighbour.
        // Live both arrive at 50ms (guitar live C=40ms). Print bakes live C.
        // Pin must be omitted(50ms) − live(40ms) = 10ms, not the full 50ms.
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    sends: [],
                    midiFx: [],
                    kind: 'audio',
                    clips: [{ startBeat: 0, endBeat: 4 }],
                    devices: [
                        {
                            id: 'dev-native',
                            name: 'Plugin',
                            type: 'external-plugin',
                            bypassed: false,
                            parameterValues: {},
                        },
                    ],
                    freezeState: { status: 'unfrozen' },
                } as any,
            ],
            selectedTrackId: null,
        });
        vi.mocked(getCompensationDelay).mockImplementation((_trackId, omitDeviceTypes) => {
            if (omitDeviceTypes?.includes('external-plugin')) {
                return 0.05;
            }
            return 0.04;
        });
        vi.mocked(renderTrackOffline).mockResolvedValue({
            sampleRate: 44100,
            numberOfChannels: 2,
            getChannelData: () => new Float32Array([0.5]),
            length: 1,
            duration: 1 / 44100,
            copyFromChannel: vi.fn(),
            copyToChannel: vi.fn(),
        });

        await freezeTrack('t1');

        const frozenCall = vi.mocked(updateTrack).mock.calls[1];
        if (!frozenCall) {
            throw new Error('expected second updateTrack call');
        }
        const storedTrack = trackStore.value!.tracks[0]!;
        expect(frozenCall[1](storedTrack).freezeState.compensationSeconds).toBeCloseTo(0.01);
    });

    it('does not omit a bypassed external-plugin from freeze compensation', async () => {
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    sends: [],
                    midiFx: [],
                    kind: 'audio',
                    clips: [{ startBeat: 0, endBeat: 4 }],
                    devices: [
                        {
                            id: 'dev-native',
                            name: 'Plugin',
                            type: 'external-plugin',
                            bypassed: true,
                            parameterValues: {},
                        },
                    ],
                    freezeState: { status: 'unfrozen' },
                } as any,
            ],
            selectedTrackId: null,
        });
        // Bypassed plugin is not omitted; live and omitted match ⇒ pin 0.
        vi.mocked(getCompensationDelay).mockReturnValue(0.016);
        vi.mocked(renderTrackOffline).mockResolvedValue({
            sampleRate: 44100,
            numberOfChannels: 2,
            getChannelData: () => new Float32Array([0.5]),
            length: 1,
            duration: 1 / 44100,
            copyFromChannel: vi.fn(),
            copyToChannel: vi.fn(),
        });

        await freezeTrack('t1');

        const frozenCall = vi.mocked(updateTrack).mock.calls[1];
        if (!frozenCall) {
            throw new Error('expected second updateTrack call');
        }
        const storedTrack = trackStore.value!.tracks[0]!;
        expect(frozenCall[1](storedTrack).freezeState.compensationSeconds).toBe(0);
        expect(getCompensationDelay).toHaveBeenCalled();
    });

    it('handles render failure gracefully', async () => {
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    sends: [],
                    midiFx: [],
                    kind: 'audio',
                    clips: [],
                    devices: [],
                    freezeState: { status: 'unfrozen' },
                } as any,
            ],
            selectedTrackId: null,
        });

        vi.mocked(renderTrackOffline).mockRejectedValue(new Error('Render crashed'));

        const didWrite = await freezeTrack('t1');

        expect(updateTrack).toHaveBeenCalledTimes(1);
        expect(executeAppAction).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'restoreFreezeState',
                payload: expect.objectContaining({
                    trackId: 't1',
                    replacement: expect.objectContaining({
                        freezeState: expect.objectContaining({ status: 'error', errorMessage: 'Render crashed' }),
                    }),
                }),
            }),
            expect.objectContaining({ skipMacroRecording: true, shouldExecute: expect.any(Function) })
        );
        expect(notifyUser).toHaveBeenCalledWith('Render crashed', 'error');
        expect(didWrite).toBe(false);
    });

    it('awaits and handles a failed diagnostic save with the exact render and settlement errors', async () => {
        trackStore.set({ tracks: [createTrack({ id: 't1', kind: 'audio', name: 'Track' })], selectedTrackId: null });
        const renderFailure = new Error('Render refused');
        const settlementFailure = new Error('Diagnostic save refused');
        const entered = Promise.withResolvers<void>();
        const settlement = Promise.withResolvers<void>();
        vi.mocked(renderTrackOffline).mockRejectedValue(renderFailure);
        vi.mocked(executeAppAction).mockImplementationOnce(() => {
            entered.resolve();
            return settlement.promise;
        });
        const log = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
        try {
            const pending = freezeTrack('t1');
            await entered.promise;
            expect(activeFreezeTasks.has('t1')).toBe(true);
            settlement.reject(settlementFailure);
            await expect(pending).resolves.toBe(false);
            expect(notifyUser).toHaveBeenCalledWith('Render refused', 'error');
            expect(notifyUser).toHaveBeenCalledWith(
                'Freeze failed: Render refused. Could not save the failure diagnostic: Diagnostic save refused',
                'error'
            );
            expect(log).toHaveBeenCalledTimes(1);
            const aggregate = log.mock.calls[0]?.[0];
            expect(aggregate).toBeInstanceOf(AggregateError);
            if (!(aggregate instanceof AggregateError)) {
                throw new TypeError('Expected the combined Freeze failure');
            }
            expect(aggregate.errors).toEqual([renderFailure, settlementFailure]);
            expect(aggregate.errors[0]).toBe(renderFailure);
            expect(aggregate.errors[1]).toBe(settlementFailure);
            expect(activeFreezeTasks.has('t1')).toBe(false);
        } finally {
            log.mockRestore();
        }
    });

    it('keeps failure admission when only freeze metadata key order changes', async () => {
        trackStore.set({ tracks: [createTrack({ id: 't1', kind: 'audio', name: 'Track' })], selectedTrackId: null });
        vi.mocked(renderTrackOffline).mockRejectedValue(new Error('Render refused'));
        vi.mocked(executeAppAction).mockImplementationOnce(async (_action, options) => {
            const state = trackStore.value;
            if (!state) {
                throw new Error('Expected the pending Freeze state');
            }
            trackStore.set({
                ...state,
                tracks: state.tracks.map((track) => ({
                    ...track,
                    freezeState: { renderProgress: 0, status: 'freezing' },
                })),
            });
            expect(options?.shouldExecute?.()).toBe(true);
        });
        await expect(freezeTrack('t1')).resolves.toBe(false);
    });

    it('uses defaults 0 and 1 if track has no clips', async () => {
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    sends: [],
                    midiFx: [],
                    kind: 'audio',
                    clips: [],
                    devices: [],
                    freezeState: { status: 'unfrozen' },
                } as any,
            ],
            selectedTrackId: null,
        });

        vi.mocked(renderTrackOffline).mockResolvedValue({
            sampleRate: 44100,
            numberOfChannels: 2,
        } as any);

        await freezeTrack('t1');

        expect(renderTrackOffline).toHaveBeenCalledWith(
            expect.any(Object),
            0,
            1,
            expect.objectContaining({ tailSeconds: 0 })
        );
    });

    it('rejects dormant VCA freeze before task, render, cache, or project work', async () => {
        const track = createTrack({ id: 'vca-1', name: 'VCA', kind: 'audio' });
        Object.defineProperty(track, 'kind', { value: 'vca' });
        trackStore.set({ tracks: [track], selectedTrackId: null });

        const didWrite = await freezeTrack('vca-1');

        expect(updateTrack).not.toHaveBeenCalled();
        expect(renderTrackOffline).not.toHaveBeenCalled();
        expect(cacheAudioBuffer).not.toHaveBeenCalled();
        expect(didWrite).toBe(false);
    });

    it('computes the bounds across multiple clips (later clip inside the range)', async () => {
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    sends: [],
                    midiFx: [],
                    kind: 'audio',
                    // first clip spans 2..6, second clip 3..5 (fully inside →
                    // neither min nor max updates on the second iteration)
                    clips: [
                        { startBeat: 2, endBeat: 6 },
                        { startBeat: 3, endBeat: 5 },
                    ],
                    devices: [],
                    freezeState: { status: 'unfrozen' },
                } as any,
            ],
            selectedTrackId: null,
        });

        vi.mocked(renderTrackOffline).mockResolvedValue({
            sampleRate: 44100,
            numberOfChannels: 2,
        } as any);

        await freezeTrack('t1');

        // startBeat stays 2, endBeat stays 6; the tail rides alongside in seconds
        expect(renderTrackOffline).toHaveBeenCalledWith(expect.any(Object), 2, 6, expect.any(Object));
    });

    it('reserves no tail for a device whose name reads like a reverb but declares none', async () => {
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    sends: [],
                    midiFx: [],
                    kind: 'audio',
                    clips: [{ startBeat: 0, endBeat: 4 }],
                    devices: [{ type: 'Reverb', parameterValues: {}, bypassed: false }],
                    freezeState: { status: 'unfrozen' },
                } as any,
            ],
            selectedTrackId: null,
        });

        vi.mocked(renderTrackOffline).mockResolvedValue({
            sampleRate: 44100,
            numberOfChannels: 2,
        } as any);

        await freezeTrack('t1');

        // The tail used to come from `type.includes('reverb')`, so this
        // descriptor-less type scored 8 beats on its name alone while the Dutch
        // Oven — a real reverb — scored 4. Names decide nothing now; only a
        // `DeviceTailDeclaration` does, and this type has none.
        expect(renderTrackOffline).toHaveBeenCalledWith(
            expect.any(Object),
            0,
            4,
            expect.objectContaining({ tailSeconds: 0 })
        );
    });

    it('prepares a typed error settlement when the offline render returns no buffer', async () => {
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    sends: [],
                    midiFx: [],
                    kind: 'audio',
                    clips: [{ startBeat: 0, endBeat: 4 }],
                    devices: [],
                    freezeState: { status: 'unfrozen' },
                } as any,
            ],
            selectedTrackId: null,
        });

        vi.mocked(renderTrackOffline).mockResolvedValue(null);

        await freezeTrack('t1');

        expect(updateTrack).toHaveBeenCalledTimes(1);
        expect(executeAppAction).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'restoreFreezeState',
                payload: expect.objectContaining({
                    replacement: expect.objectContaining({
                        freezeState: expect.objectContaining({ status: 'error', errorMessage: 'Render failed' }),
                    }),
                }),
            }),
            expect.objectContaining({ skipMacroRecording: true })
        );
    });

    it('restores the unfrozen state when the render is aborted by the user', async () => {
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    sends: [],
                    midiFx: [],
                    kind: 'audio',
                    clips: [{ startBeat: 0, endBeat: 4 }],
                    devices: [],
                    frozen: false,
                    freezeState: { status: 'unfrozen' },
                } as any,
            ],
            selectedTrackId: null,
        });

        // The freeze run registers its AbortController in activeFreezeTasks.
        // Reject the render using that controller's signal so the abort branch
        // (not the generic error branch) runs.
        vi.mocked(renderTrackOffline).mockImplementation(() => {
            const controller = activeFreezeTasks.get('t1');
            controller?.abort();
            return Promise.reject(new Error('aborted'));
        });

        const didWrite = await freezeTrack('t1');

        const errorCall = vi.mocked(updateTrack).mock.calls[1];
        if (!errorCall) {
            throw new Error('expected second updateTrack call');
        }
        const storedTrack = trackStore.value!.tracks[0];
        if (!storedTrack) {
            throw new Error('expected track in store');
        }
        const restoredTrack = errorCall[1](storedTrack);
        expect(restoredTrack.freezeState.status).toBe('unfrozen');
        expect(restoredTrack.frozen).toBe(false);
        expect(didWrite).toBe(true);
    });

    it('keeps the stale take frozen when its refresh is cancelled', async () => {
        const staleFreezeState = {
            status: 'stale' as const,
            freezeId: 'freeze-old',
            frozenBufferId: 'freeze-old',
            sourceContentHash: 'old-hash',
            renderedAt: 1000,
        };
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    sends: [],
                    midiFx: [],
                    kind: 'audio',
                    clips: [{ startBeat: 0, endBeat: 4 }],
                    devices: [],
                    frozen: true,
                    frozenBufferId: 'freeze-old',
                    freezeState: staleFreezeState,
                } as any,
            ],
            selectedTrackId: null,
        });
        vi.mocked(renderTrackOffline).mockImplementation(() => {
            activeFreezeTasks.get('t1')?.abort();
            return Promise.reject(new Error('aborted'));
        });

        const didWrite = await freezeTrack('t1');

        const storedTrack = trackStore.value?.tracks[0];
        expect(storedTrack?.frozen).toBe(true);
        expect(storedTrack?.frozenBufferId).toBe('freeze-old');
        expect(storedTrack?.freezeState).toEqual(staleFreezeState);
        expect(didWrite).toBe(true);
    });

    it('records a String-coerced message when the thrown value is not an Error', async () => {
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    sends: [],
                    midiFx: [],
                    kind: 'audio',
                    clips: [{ startBeat: 0, endBeat: 4 }],
                    devices: [],
                    freezeState: { status: 'unfrozen' },
                } as any,
            ],
            selectedTrackId: null,
        });

        vi.mocked(renderTrackOffline).mockRejectedValue('a string failure');

        const didWrite = await freezeTrack('t1');

        expect(updateTrack).toHaveBeenCalledTimes(1);
        expect(executeAppAction).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'restoreFreezeState',
                payload: expect.objectContaining({
                    replacement: expect.objectContaining({
                        freezeState: expect.objectContaining({ status: 'error', errorMessage: 'a string failure' }),
                    }),
                }),
            }),
            expect.objectContaining({ skipMacroRecording: true })
        );
        expect(notifyUser).toHaveBeenCalledWith('a string failure', 'error');
        expect(didWrite).toBe(false);
    });

    it('aborts a previously in-flight freeze for the same track before starting a new one', async () => {
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    sends: [],
                    midiFx: [],
                    kind: 'audio',
                    clips: [{ startBeat: 0, endBeat: 4 }],
                    devices: [],
                    freezeState: { status: 'unfrozen' },
                } as any,
            ],
            selectedTrackId: null,
        });
        const previousController = new AbortController();
        const abortSpy = vi.spyOn(previousController, 'abort');
        activeFreezeTasks.set('t1', previousController);

        vi.mocked(renderTrackOffline).mockResolvedValue({
            sampleRate: 44100,
            numberOfChannels: 2,
        } as any);

        await freezeTrack('t1');

        // The pre-existing task is aborted before the new render begins.
        expect(abortSpy).toHaveBeenCalled();
    });

    it('reports render progress through the onProgress callback', async () => {
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    sends: [],
                    midiFx: [],
                    kind: 'audio',
                    clips: [{ startBeat: 0, endBeat: 4 }],
                    devices: [],
                    freezeState: { status: 'unfrozen' },
                } as any,
            ],
            selectedTrackId: null,
        });

        vi.mocked(renderTrackOffline).mockImplementation((_, __, ___, opts) => {
            opts?.onProgress?.(0.5);
            return Promise.resolve({ sampleRate: 44100, numberOfChannels: 2 } as any);
        });

        await freezeTrack('t1');

        // Three updateTrack calls: freezing, progress (0.5), frozen.
        const progressCall = vi.mocked(updateTrack).mock.calls[1];
        if (!progressCall) {
            throw new Error('expected progress updateTrack call');
        }
        const storedTrack = trackStore.value!.tracks[0];
        if (!storedTrack) {
            throw new Error('expected track in store');
        }
        const progressTrack = progressCall[1](storedTrack);
        expect(progressTrack.freezeState.renderProgress).toBe(0.5);
    });

    it('records a tail length the transport tempo cannot move', async () => {
        transportMock.value = { tempo: 60 };
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    sends: [],
                    midiFx: [],
                    kind: 'audio',
                    clips: [{ startBeat: 0, endBeat: 4 }],
                    devices: [],
                    freezeState: { status: 'unfrozen' },
                } as any,
            ],
            selectedTrackId: null,
        });

        vi.mocked(renderTrackOffline).mockResolvedValue({
            sampleRate: 44100,
            numberOfChannels: 2,
        } as any);

        await freezeTrack('t1');

        const frozenCall = vi.mocked(updateTrack).mock.calls.at(-1);
        if (!frozenCall) {
            throw new Error('expected frozen updateTrack call');
        }
        const storedTrack = trackStore.value!.tracks[0];
        if (!storedTrack) {
            throw new Error('expected track in store');
        }
        const frozenTrack = frozenCall[1](storedTrack);
        // A beat-denominated tail read 4 s here and 2 s at 120 BPM for the same
        // empty chain. A declared tail is a duration: this chain declares none,
        // and the tempo has no say in that.
        expect(frozenTrack.freezeState.renderSettings?.tailLengthSeconds).toBe(0);
    });
});
