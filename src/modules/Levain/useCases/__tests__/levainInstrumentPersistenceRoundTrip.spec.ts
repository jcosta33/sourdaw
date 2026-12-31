import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Container } from '#/infra/di/Container';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import {
    defaultTrackState,
    persistDeviceParam,
    resolveEligibleDeviceWriteTarget,
    sanitizeTrackSnapshot,
    trackStore,
    type Track,
} from '#/modules/Arrangement/stores';

import { defaultLevainState, levainStore, updateMicPosition } from '../../stores/levainStore';
import { hydrateLevainStateFromProject } from '../hydrateLevainStateFromProject';
import { createLevainBridge } from '../levainParamBridge/helpers';
import { levainBridge } from '../levainParamBridge/levainBridge';
import { registerLevainDevice } from '../levainParamBridge/registerLevainDevice';
import { prepareOfflineLevain } from '../prepareOfflineLevain';

const mocks = vi.hoisted(() => ({
    autoLoadLevainSamples: vi.fn(() => Promise.resolve(null)),
}));

vi.mock('../autoLoadSamples', () => ({
    autoLoadLevainSamples: mocks.autoLoadLevainSamples,
}));

const DEVICE_ID = 'levain-1';

type PostedMessage = { type: string; instrumentId?: string; name?: string; value?: number };

function fakePort(): { port: MessagePort; posted: PostedMessage[] } {
    const posted: PostedMessage[] = [];
    const port = {
        postMessage: (message: PostedMessage) => {
            posted.push(message);
        },
    } as unknown as MessagePort;
    return { port, posted };
}

/**
 * Built through the projection rather than as a `Track` literal, so the fixture is
 * a track the document could actually produce and the spec stays on Arrangement's
 * contract barrel.
 */
function makeLevainTracks(deviceState?: Track['devices'][number]['deviceState']): Track[] {
    return sanitizeTrackSnapshot({
        tracks: [
            {
                id: 'track-1',
                name: 'Cellos',
                kind: 'midi',
                devices: [
                    {
                        id: DEVICE_ID,
                        name: 'Levain',
                        type: 'levain',
                        bypassed: false,
                        parameterValues: { masterGain: 0.8, current_articulation: 2 },
                        deviceState,
                    },
                ],
            },
        ],
        selectedTrackId: null,
    }).tracks;
}

/**
 * A Levain patch is mostly numbers, and numbers already round-trip through
 * `Device.parameterValues`. Its instrument id does not — `persistDevicePatch` keeps
 * only finite numbers — so a reopened orchestral arrangement came back playing
 * violin-1 on the cello, horn and timpani tracks, live and in the export, with no
 * error of any kind.
 *
 * `sanitizeTrackSnapshot` is the projection step that makes this a real reload
 * rather than a store echo: it is the exact function the CRDT hydrate and the file
 * import both run through, and it rebuilds each device field by field, so anything
 * it does not carry is gone no matter what the store held a moment earlier.
 */
describe('Levain instrument persistence round trip', () => {
    beforeEach(() => {
        mocks.autoLoadLevainSamples.mockClear();
        mocks.autoLoadLevainSamples.mockImplementation(() => Promise.resolve(null));
        levainStore.set({});
        trackStore.set({ ...defaultTrackState, tracks: makeLevainTracks() });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('renders the saved instrument and articulation in export after a reload', async () => {
        trackStore.set({
            ...defaultTrackState,
            tracks: makeLevainTracks({ version: 1, data: { instrumentId: 'cello', currentArticulation: 'tremolo' } }),
        });

        expect(hydrateLevainStateFromProject(DEVICE_ID)?.patch.instrumentId).toBe('cello');
        expect(hydrateLevainStateFromProject(DEVICE_ID)?.patch.currentArticulation).toBe('tremolo');

        const { port, posted } = fakePort();
        await prepareOfflineLevain({ deviceId: DEVICE_ID, port });

        expect(posted).toContainEqual({ type: 'param', name: 'current_articulation', value: 13 });
        expect(mocks.autoLoadLevainSamples).toHaveBeenCalledWith(
            DEVICE_ID,
            port,
            'cello',
            undefined,
            undefined,
            'none'
        );
    });

    it('plays the instrument project truth holds after a reload wiped the session store', async () => {
        // The reader alone, with a chunk the document already carries — a project
        // saved in an earlier session and opened by a build that has registered no
        // device yet.
        trackStore.set({
            ...defaultTrackState,
            tracks: makeLevainTracks({ version: 1, data: { instrumentId: 'cello' } }),
        });
        levainStore.set({});
        const { port, posted } = fakePort();

        await prepareOfflineLevain({ deviceId: DEVICE_ID, port });

        expect(posted).toContainEqual({ type: 'param', name: 'current_articulation', value: 0 });
        expect(mocks.autoLoadLevainSamples).toHaveBeenCalledWith(
            DEVICE_ID,
            port,
            'cello',
            undefined,
            undefined,
            'none'
        );
    });

    it('prefers canonical project ids over conflicting legacy engine ids after reload', () => {
        const tracks = makeLevainTracks({ version: 1, data: { instrumentId: 'cello' } });
        const device = tracks[0]?.devices[0];
        if (!device) {
            throw new Error('Expected the Levain persistence fixture device');
        }
        device.parameterValues = {
            masterGain: 0.42,
            master_gain: 1.4,
            humanize: 0.23,
            humanize_amount: 0.91,
            legatoEnabled: 0,
            legato_enabled: 1,
            releaseTriggersEnabled: 0,
            release_triggers_enabled: 1,
            releaseTriggersDynamicScale: 1,
            release_triggers_dynamic_scale: 0,
            releaseTriggersDurationScaleMax: 0.32,
            release_triggers_duration_scale_max: 4,
        };
        trackStore.set({ ...defaultTrackState, tracks });
        levainStore.set({});

        const hydrated = hydrateLevainStateFromProject(DEVICE_ID);

        expect(hydrated?.patch.masterGain).toBe(0.42);
        expect(hydrated?.patch.humanize.amount).toBe(0.23);
        expect(hydrated?.patch.legato.enabled).toBe(false);
        expect(hydrated?.patch.releaseTriggers).toEqual({ enabled: false, dynamicScale: true, durationScaleMax: 0.32 });
    });

    it('round-trips live patch edits through project truth into the complete offline engine state', async () => {
        const rafCallbacks: FrameRequestCallback[] = [];
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
            rafCallbacks.push(callback);
            return rafCallbacks.length;
        });
        vi.stubGlobal('cancelAnimationFrame', vi.fn());
        const bridge = createLevainBridge({
            persistDeviceParam,
            resolveEligibleDeviceWriteTarget,
            autoLoadLevainSamples: vi.fn().mockResolvedValue(null),
            setLoadedMicPositions: vi.fn(),
            // This case follows project truth into the offline engine state;
            // the native session is not part of that round trip.
            writeNativeBuiltinParameters: vi.fn(),
            sendNativeLiveMidiControl: vi.fn(() => Promise.resolve(true)),
        });
        await bridge.registerLevainDevice(DEVICE_ID, { setParam: vi.fn(), handleCc: vi.fn() }, fakePort().port);

        bridge.setLevainParamWithAudio(DEVICE_ID, 'masterGain', 0.47);
        bridge.setLevainParamWithAudio(DEVICE_ID, 'expression', {
            ...defaultLevainState.patch.expression,
            dynamicCrossfadeTime: 0.16,
            vibratoRateMin: 3.4,
            vibratoRateMax: 6.8,
            vibratoDepthMax: 19,
            vibratoOnsetDelay: 0.12,
        });
        bridge.setLevainParamWithAudio(DEVICE_ID, 'legato', {
            ...defaultLevainState.patch.legato,
            enabled: false,
            adaptiveSpeed: false,
            slowThresholdMs: 420,
            fastThresholdMs: 80,
            portamentoVelocityThreshold: 88,
        });
        bridge.setLevainParamWithAudio(DEVICE_ID, 'humanize', {
            ...defaultLevainState.patch.humanize,
            amount: 0.28,
            timingMaxMs: 8,
            tuningMaxCents: 4,
            dynamicMax: 0.07,
            vibratoVarMax: 0.12,
        });
        updateMicPosition(DEVICE_ID, 0, { volume: 0.34, pan: -0.25, enabled: false });
        bridge.sendMicParamToEngine(DEVICE_ID, 0, 'volume', 0.34);
        bridge.sendMicParamToEngine(DEVICE_ID, 0, 'pan', -0.25);
        bridge.sendMicParamToEngine(DEVICE_ID, 0, 'enabled', 0);
        for (const callback of rafCallbacks.splice(0)) {
            callback(0);
        }

        const savedParameters = trackStore.value?.tracks[0]?.devices[0]?.parameterValues;
        expect(savedParameters).toEqual(
            expect.objectContaining({
                masterGain: 0.47,
                humanize: 0.28,
                legatoEnabled: 0,
                expressionDynamicCrossfadeTime: 0.16,
                mic0Volume: 0.34,
            })
        );

        const projected = sanitizeTrackSnapshot(trackStore.value);
        trackStore.set({ ...defaultTrackState, tracks: projected.tracks });
        levainStore.set({});
        const { port, posted } = fakePort();

        await prepareOfflineLevain({ deviceId: DEVICE_ID, port });

        expect(posted).toEqual(
            expect.arrayContaining([
                { type: 'param', name: 'master_gain', value: 0.47 },
                { type: 'param', name: 'expression_dynamic_crossfade_time', value: 0.16 },
                { type: 'param', name: 'expression_vibrato_rate_min', value: 3.4 },
                { type: 'param', name: 'expression_vibrato_rate_max', value: 6.8 },
                { type: 'param', name: 'expression_vibrato_depth_max', value: 19 },
                { type: 'param', name: 'expression_vibrato_onset_delay', value: 0.12 },
                { type: 'param', name: 'legato_enabled', value: 0 },
                { type: 'param', name: 'legato_adaptive_speed', value: 0 },
                { type: 'param', name: 'legato_slow_threshold_ms', value: 420 },
                { type: 'param', name: 'legato_fast_threshold_ms', value: 80 },
                { type: 'param', name: 'legato_portamento_velocity_threshold', value: 88 },
                { type: 'param', name: 'humanize_amount', value: 0.28 },
                { type: 'param', name: 'humanize_timing_max_ms', value: 8 },
                { type: 'param', name: 'humanize_tuning_max_cents', value: 4 },
                { type: 'param', name: 'humanize_dynamic_max', value: 0.07 },
                { type: 'param', name: 'humanize_vibrato_var_max', value: 0.12 },
                { type: 'param', name: 'mic_0_volume', value: 0.34 },
                { type: 'param', name: 'mic_0_pan', value: -0.25 },
                { type: 'param', name: 'mic_0_enabled', value: 0 },
            ])
        );
    });

    it.each([
        { enabled: false, dynamicScale: true },
        { enabled: true, dynamicScale: false },
        { enabled: false, dynamicScale: false },
    ])(
        'restores release tails $enabled and dynamic tails $dynamicScale after reload',
        async ({ enabled, dynamicScale }) => {
            const callbacks: FrameRequestCallback[] = [];
            vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
                callbacks.push(callback);
                return callbacks.length;
            });
            vi.stubGlobal('cancelAnimationFrame', vi.fn());
            trackStore.set({
                ...defaultTrackState,
                tracks: makeLevainTracks({ version: 1, data: { instrumentId: 'flute' } }),
            });
            const bridge = createLevainBridge({
                persistDeviceParam,
                resolveEligibleDeviceWriteTarget,
                autoLoadLevainSamples: vi.fn().mockResolvedValue(null),
                setLoadedMicPositions: vi.fn(),
                writeNativeBuiltinParameters: vi.fn(),
                sendNativeLiveMidiControl: vi.fn(() => Promise.resolve(true)),
            });
            await bridge.registerLevainDevice(DEVICE_ID, { setParam: vi.fn(), handleCc: vi.fn() }, fakePort().port);
            const releaseTriggers = { enabled, dynamicScale, durationScaleMax: 0.32 };
            const canonicalTails = {
                releaseTriggersEnabled: Number(enabled),
                releaseTriggersDynamicScale: Number(dynamicScale),
            };
            bridge.setLevainParamWithAudio(DEVICE_ID, 'masterGain', 0.78);
            bridge.setLevainParamWithAudio(DEVICE_ID, 'releaseTriggers', releaseTriggers);
            for (const callback of callbacks.splice(0)) {
                callback(0);
            }
            const saved = trackStore.value?.tracks[0]?.devices[0]?.parameterValues;
            expect(saved).toMatchObject({ masterGain: 0.78, releaseTriggersDurationScaleMax: 0.32, ...canonicalTails });
            const projected = sanitizeTrackSnapshot(trackStore.value);
            const projectedParameters = projected.tracks[0]?.devices[0]?.parameterValues;
            expect(projectedParameters).toMatchObject({
                masterGain: 0.78,
                releaseTriggersDurationScaleMax: 0.32,
                ...canonicalTails,
            });
            trackStore.set({ ...defaultTrackState, tracks: projected.tracks });
            levainStore.set({});
            const hydrated = hydrateLevainStateFromProject(DEVICE_ID);
            expect(hydrated?.patch.instrumentId).toBe('flute');
            expect(hydrated?.patch.masterGain).toBe(0.78);
            expect(hydrated?.patch.releaseTriggers).toEqual(releaseTriggers);
        }
    );

    it('still reaches the module default for a device project truth holds no chunk for', async () => {
        // Presence pin for the two tests above: the fallback must remain reachable,
        // or "restores the saved instrument" would also be satisfied by a reader
        // that hard-codes one.
        const { port, posted } = fakePort();

        await prepareOfflineLevain({ deviceId: DEVICE_ID, port });

        expect(posted).toContainEqual({ type: 'param', name: 'current_articulation', value: 0 });
    });

    it('registers a reloaded device onto the saved instrument, not onto the default', async () => {
        // Live playback, not the export: `registerLevainDevice` is what seeds the
        // session store and starts the sample load when the device chain is built,
        // and it ran before anything had told it which instrument this device is.
        Container.clear();
        const autoLoadLevainSamples = vi.fn().mockResolvedValue(null);
        injectDependencies(levainBridge, {
            persistDeviceParam: vi.fn(),
            writeNativeBuiltinParameters: vi.fn(),
            sendNativeLiveMidiControl: vi.fn(() => Promise.resolve(true)),
            autoLoadLevainSamples,
            setLoadedMicPositions: vi.fn(),
            resolveEligibleDeviceWriteTarget: (deviceId: string) => ({
                status: 'eligible' as const,
                trackId: 'track-1',
                deviceId,
            }),
        });
        trackStore.set({
            ...defaultTrackState,
            tracks: makeLevainTracks({ version: 1, data: { instrumentId: 'timpani' } }),
        });
        levainStore.set({});

        const port = fakePort().port;
        await registerLevainDevice(DEVICE_ID, { setParam: vi.fn(), handleCc: vi.fn() }, port);

        expect(levainStore.value?.[DEVICE_ID]?.patch.instrumentId).toBe('timpani');
        expect(autoLoadLevainSamples).toHaveBeenCalledWith(
            DEVICE_ID,
            port,
            'timpani',
            expect.any(AbortSignal),
            expect.any(Function)
        );
    });

    it('does not write a chunk for a device that only appeared', () => {
        // Registration is not an edit. Committing on first sight would write a chunk
        // for every Levain ever loaded and mark a freshly opened project dirty.
        levainStore.set({ [DEVICE_ID]: { ...defaultLevainState } });

        expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState).toBeUndefined();
    });
});
