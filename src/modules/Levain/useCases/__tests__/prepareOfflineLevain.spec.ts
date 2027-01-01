import { beforeEach, describe, expect, it, vi } from 'vitest';

import { toLevainDeviceState } from '../../models/LevainDeviceState';
import { type MicPositionType } from '../../models/LevainPatch';
import { loadInstrumentFromManifest } from '../../repositories/sampleLoader/loadInstrumentFromManifest';
import { defaultLevainState, levainStore, shownLoadFailure } from '../../stores/levainStore';
import { captureOfflineLevain } from '../captureOfflineLevain';
import { prepareOfflineLevain } from '../prepareOfflineLevain';

const mocks = vi.hoisted(() => ({
    autoLoadLevainSamples: vi.fn(
        (
            _deviceId: string,
            _port: MessagePort,
            _instrumentId: string,
            _signal?: AbortSignal
        ): Promise<readonly (MicPositionType | null)[] | null> => Promise.resolve(null)
    ),
}));

vi.mock('../autoLoadSamples', () => ({
    autoLoadLevainSamples: mocks.autoLoadLevainSamples,
}));

// Only the cases that run the real loader route reach these two.
vi.mock('../../repositories/sampleLoader/loadInstrumentFromManifest', () => ({
    loadInstrumentFromManifest: vi.fn(),
}));

vi.mock('../../repositories/sampleLoader/resolveSampleBasePath', () => ({
    resolveSampleBasePath: vi.fn((instrumentId: string) => Promise.resolve(`/samples/levain/${instrumentId}`)),
}));

type PostedMessage = { type: string; instrumentId?: string; name?: string; value?: number; cc?: number };

function fakePort(): { port: MessagePort; posted: PostedMessage[] } {
    const posted: PostedMessage[] = [];
    const port = {
        postMessage: (message: PostedMessage) => {
            posted.push(message);
        },
    } as unknown as MessagePort;
    return { port, posted };
}

describe('prepareOfflineLevain', () => {
    beforeEach(() => {
        mocks.autoLoadLevainSamples.mockClear();
        mocks.autoLoadLevainSamples.mockImplementation(() => Promise.resolve(null));
        levainStore.set({});
    });

    it('uses a captured patch after the same device id receives a different live patch', async () => {
        const state = structuredClone(defaultLevainState);
        state.patch.instrumentId = 'cello';
        state.patch.masterGain = 0.37;
        levainStore.set({ 'device-a': state });
        const captured = captureOfflineLevain({ deviceId: 'device-a' });
        state.patch.masterGain = 0.92;
        levainStore.set({ 'device-a': defaultLevainState });
        const { port, posted } = fakePort();

        await prepareOfflineLevain({ deviceId: 'device-a', port, captured });

        expect(posted).toContainEqual({ type: 'param', name: 'master_gain', value: 0.37 });
        expect(mocks.autoLoadLevainSamples).toHaveBeenCalledWith(
            'device-a',
            port,
            'cello',
            undefined,
            undefined,
            'none'
        );
    });

    it('hydrates an alternate supplied device without borrowing or writing live owner state', async () => {
        levainStore.set({ 'device-a': defaultLevainState });
        const live = structuredClone(levainStore.value);
        const device = {
            parameterValues: { masterGain: 0.28 },
            deviceState: toLevainDeviceState({ ...defaultLevainState.patch, instrumentId: 'cello' }),
        };
        const captured = captureOfflineLevain({ deviceId: 'device-a', device, state: null });
        device.parameterValues.masterGain = 0.91;
        device.deviceState.data.instrumentId = 'violin-1';
        const { port, posted } = fakePort();

        await prepareOfflineLevain({ deviceId: 'device-a', port, captured });

        expect(posted).toContainEqual({ type: 'param', name: 'master_gain', value: 0.28 });
        expect(mocks.autoLoadLevainSamples).toHaveBeenCalledWith(
            'device-a',
            port,
            'cello',
            undefined,
            undefined,
            'none'
        );
        expect(levainStore.value).toEqual(live);
    });

    it('loads the instrument selected by the device patch without mutating the engine first', async () => {
        const { port, posted } = fakePort();
        levainStore.set({
            'device-a': {
                ...defaultLevainState,
                patch: { ...defaultLevainState.patch, instrumentId: 'cello', currentArticulation: 'tremolo' },
            },
        });

        await prepareOfflineLevain({ deviceId: 'device-a', port });

        expect(posted).toContainEqual({ type: 'param', name: 'current_articulation', value: 13 });
        expect(mocks.autoLoadLevainSamples).toHaveBeenCalledWith(
            'device-a',
            port,
            'cello',
            undefined,
            undefined,
            'none'
        );
    });

    it('applies the complete numeric patch before the offline sample bank starts loading', async () => {
        const { port, posted } = fakePort();
        const postedWhenLoadStarted: PostedMessage[] = [];
        const patch = {
            ...defaultLevainState.patch,
            masterGain: 0.61,
            currentArticulation: 'tremolo' as const,
            legato: {
                ...defaultLevainState.patch.legato,
                enabled: false,
                adaptiveSpeed: false,
                slowThresholdMs: 410,
                fastThresholdMs: 85,
                portamentoVelocityThreshold: 91,
            },
            humanize: {
                ...defaultLevainState.patch.humanize,
                amount: 0.27,
                timingMaxMs: 9,
                tuningMaxCents: 3,
                dynamicMax: 0.06,
                vibratoVarMax: 0.11,
            },
            expression: {
                ...defaultLevainState.patch.expression,
                dynamicCrossfadeTime: 0.18,
                vibratoRateMin: 3.2,
                vibratoRateMax: 6.4,
                vibratoDepthMax: 18,
                vibratoOnsetDelay: 0.14,
            },
            micPositions: defaultLevainState.patch.micPositions.map((mic, index) => ({
                ...mic,
                volume: [0.2, 0.3, 0.4][index] ?? mic.volume,
                pan: [-0.4, 0, 0.4][index] ?? mic.pan,
                enabled: index !== 1,
            })),
        };
        levainStore.set({ 'device-a': { ...defaultLevainState, patch } });
        mocks.autoLoadLevainSamples.mockImplementation(() => {
            postedWhenLoadStarted.push(...posted);
            return Promise.resolve(null);
        });

        await prepareOfflineLevain({ deviceId: 'device-a', port });

        expect(postedWhenLoadStarted).toEqual([
            { type: 'param', name: 'master_gain', value: 0.61 },
            { type: 'param', name: 'current_articulation', value: 13 },
            { type: 'param', name: 'legato_enabled', value: 0 },
            { type: 'param', name: 'legato_adaptive_speed', value: 0 },
            { type: 'param', name: 'legato_slow_threshold_ms', value: 410 },
            { type: 'param', name: 'legato_fast_threshold_ms', value: 85 },
            { type: 'param', name: 'legato_portamento_velocity_threshold', value: 91 },
            { type: 'param', name: 'humanize_amount', value: 0.27 },
            { type: 'param', name: 'humanize_timing_max_ms', value: 9 },
            { type: 'param', name: 'humanize_tuning_max_cents', value: 3 },
            { type: 'param', name: 'humanize_dynamic_max', value: 0.06 },
            { type: 'param', name: 'humanize_vibrato_var_max', value: 0.11 },
            { type: 'param', name: 'expression_dynamic_crossfade_time', value: 0.18 },
            { type: 'param', name: 'expression_vibrato_rate_min', value: 3.2 },
            { type: 'param', name: 'expression_vibrato_rate_max', value: 6.4 },
            { type: 'param', name: 'expression_vibrato_depth_max', value: 18 },
            { type: 'param', name: 'expression_vibrato_onset_delay', value: 0.14 },
            { type: 'param', name: 'mic_0_volume', value: 0.2 },
            { type: 'param', name: 'mic_0_pan', value: -0.4 },
            { type: 'param', name: 'mic_0_enabled', value: 1 },
            { type: 'param', name: 'mic_1_volume', value: 0.3 },
            { type: 'param', name: 'mic_1_pan', value: 0 },
            { type: 'param', name: 'mic_1_enabled', value: 0 },
            { type: 'param', name: 'mic_2_volume', value: 0.4 },
            { type: 'param', name: 'mic_2_pan', value: 0.4 },
            { type: 'param', name: 'mic_2_enabled', value: 1 },
        ]);
    });

    it('leaves instrument identity and sample-bank replacement in one loader transaction', async () => {
        const { port, posted } = fakePort();
        const postedWhenLoadStarted: PostedMessage[] = [];
        mocks.autoLoadLevainSamples.mockImplementation(() => {
            postedWhenLoadStarted.push(...posted);
            return Promise.resolve(null);
        });

        await prepareOfflineLevain({ deviceId: 'device-a', port });

        expect(postedWhenLoadStarted).toContainEqual({ type: 'param', name: 'current_articulation', value: 0 });
    });

    it('loads the selected instrument into that device port, forwarding the abort signal', async () => {
        const { port } = fakePort();
        const controller = new AbortController();
        levainStore.set({
            'device-a': { ...defaultLevainState, patch: { ...defaultLevainState.patch, instrumentId: 'cello' } },
        });

        await prepareOfflineLevain({ deviceId: 'device-a', port, signal: controller.signal });

        expect(mocks.autoLoadLevainSamples).toHaveBeenCalledWith(
            'device-a',
            port,
            'cello',
            controller.signal,
            undefined,
            'none'
        );
    });

    it('falls back to the default instrument for a device with no patch entry', async () => {
        const { port, posted } = fakePort();

        await prepareOfflineLevain({ deviceId: 'never-opened', port });

        expect(posted).toContainEqual({ type: 'param', name: 'current_articulation', value: 0 });
        expect(mocks.autoLoadLevainSamples).toHaveBeenCalledWith(
            'never-opened',
            port,
            defaultLevainState.patch.instrumentId,
            undefined,
            undefined,
            'none'
        );
    });

    it('does not resolve until the zone load has finished', async () => {
        // The reason this matters: an offline context renders faster than real
        // time, so a load that is merely started never lands. Starting it is not
        // enough — the caller must be able to wait for it.
        function ignoreRelease(_value: readonly MicPositionType[] | null): void {}
        let releaseLoad: (value: readonly MicPositionType[] | null) => void = ignoreRelease;
        mocks.autoLoadLevainSamples.mockImplementation(
            () =>
                new Promise<readonly MicPositionType[] | null>((resolve) => {
                    releaseLoad = resolve;
                })
        );

        let settled = false;
        const pending = prepareOfflineLevain({ deviceId: 'device-a', port: fakePort().port }).then(() => {
            settled = true;
            return undefined;
        });

        await Promise.resolve();
        await Promise.resolve();
        expect(settled).toBe(false);

        releaseLoad(null);
        await pending;
        expect(settled).toBe(true);
    });

    it('rejects the offline preparation when the DSP bank cannot be committed', async () => {
        mocks.autoLoadLevainSamples.mockRejectedValueOnce(new Error('bank commit rejected'));

        await expect(prepareOfflineLevain({ deviceId: 'device-a', port: fakePort().port })).rejects.toThrow(
            'bank commit rejected'
        );
    });

    describe('the live panel while an export or freeze loads its own copy of the bank', () => {
        const liveState = { ...defaultLevainState, sampleLoadError: 'live load failed' };

        beforeEach(async () => {
            const actual = await vi.importActual<typeof import('../autoLoadSamples')>('../autoLoadSamples');
            mocks.autoLoadLevainSamples.mockImplementation(actual.autoLoadLevainSamples);
            levainStore.set({ 'device-a': liveState });
        });

        it('writes no progress and leaves a live load error in place', async () => {
            vi.mocked(loadInstrumentFromManifest).mockImplementationOnce((input) => {
                input.onProgress?.(0.5);
                return Promise.resolve(undefined);
            });
            const before = levainStore.value;

            await prepareOfflineLevain({ deviceId: 'device-a', port: fakePort().port });

            expect(loadInstrumentFromManifest).toHaveBeenCalled();
            expect(levainStore.value).toBe(before);
        });

        it('still records a failure of its own, apart from the live load error', async () => {
            vi.mocked(loadInstrumentFromManifest).mockRejectedValueOnce(new Error('offline bank rejected'));

            await expect(prepareOfflineLevain({ deviceId: 'device-a', port: fakePort().port })).rejects.toThrow(
                'offline bank rejected'
            );

            expect(levainStore.value?.['device-a']).toEqual({
                ...liveState,
                offlineLoadError: 'offline bank rejected',
            });
        });

        it.each([
            ['a healthy panel', defaultLevainState],
            ['a live load error', liveState],
        ])('leaves %s as it was after a failed export and then a successful one', async (_start, start) => {
            levainStore.set({ 'device-a': start });
            vi.mocked(loadInstrumentFromManifest)
                .mockRejectedValueOnce(new Error('offline bank rejected'))
                .mockResolvedValueOnce(undefined);

            await expect(prepareOfflineLevain({ deviceId: 'device-a', port: fakePort().port })).rejects.toThrow(
                'offline bank rejected'
            );
            await prepareOfflineLevain({ deviceId: 'device-a', port: fakePort().port });

            expect(levainStore.value?.['device-a']).toEqual(start);
        });

        it('still reports a failed export after a live load has run to its end', async () => {
            vi.useFakeTimers();
            levainStore.set({ 'device-a': defaultLevainState });
            const report = () => shownLoadFailure(levainStore.value!['device-a']!);
            const whileLoading = vi.fn();
            vi.mocked(loadInstrumentFromManifest)
                .mockRejectedValueOnce(new Error('offline bank rejected'))
                .mockImplementationOnce((input) => {
                    input.onProgress?.(0.5);
                    whileLoading(report());
                    return Promise.resolve(undefined);
                });

            await expect(prepareOfflineLevain({ deviceId: 'device-a', port: fakePort().port })).rejects.toThrow(
                'offline bank rejected'
            );
            await mocks.autoLoadLevainSamples('device-a', fakePort().port, 'violin-1');
            await vi.advanceTimersByTimeAsync(300);
            vi.useRealTimers();

            expect(whileLoading).toHaveBeenCalledExactlyOnceWith(null);
            expect(levainStore.value?.['device-a']?.sampleLoadProgress).toBeNull();
            expect(report()).toEqual({ of: 'render', message: 'offline bank rejected' });
        });
    });

    describe('loadedMicPositions ownership — the offline route never writes it', () => {
        // The offline render drives the same loader with the live device's id
        // and an offline render node's port, standing in for the live worklet.
        // Writing `loadedMicPositions` from here would let an export or freeze
        // clear or overwrite the rows the live panel is showing.
        beforeEach(() => {
            levainStore.set({ 'device-a': { ...defaultLevainState, loadedMicPositions: ['close'] } });
        });

        it('leaves the live loadedMicPositions in place when the offline load succeeds', async () => {
            mocks.autoLoadLevainSamples.mockResolvedValueOnce(['decca-tree']);

            await prepareOfflineLevain({ deviceId: 'device-a', port: fakePort().port });

            expect(levainStore.value?.['device-a']?.loadedMicPositions).toEqual(['close']);
        });

        it('leaves the live loadedMicPositions in place when the offline load is aborted', async () => {
            const controller = new AbortController();
            controller.abort();
            mocks.autoLoadLevainSamples.mockResolvedValueOnce(null);

            await prepareOfflineLevain({ deviceId: 'device-a', port: fakePort().port, signal: controller.signal });

            expect(levainStore.value?.['device-a']?.loadedMicPositions).toEqual(['close']);
        });

        it('leaves the live loadedMicPositions in place when the offline load fails', async () => {
            mocks.autoLoadLevainSamples.mockRejectedValueOnce(new Error('offline bank rejected'));

            await expect(prepareOfflineLevain({ deviceId: 'device-a', port: fakePort().port })).rejects.toThrow(
                'offline bank rejected'
            );

            expect(levainStore.value?.['device-a']?.loadedMicPositions).toEqual(['close']);
        });
    });

    describe('performance knob macro replay', () => {
        it('replays saved macros and applies Space after the offline sample bank commits', async () => {
            const { port, posted } = fakePort();
            const postedBeforeBankLoad: PostedMessage[] = [];
            mocks.autoLoadLevainSamples.mockImplementationOnce(() => {
                postedBeforeBankLoad.push(...posted);
                return Promise.resolve(['decca-tree', 'room', 'close']);
            });
            const device = {
                parameterValues: {
                    humanize: 0.25,
                    macroDynamics: 0.2,
                    macroExpression: 0.4,
                    macroVibrato: 0.7,
                    macroTightness: 0.9,
                    macroSpace: 0.8,
                    macroTone: 0.85,
                    macroAttack: 0.65,
                    macroRelease: 0.15,
                },
                deviceState: toLevainDeviceState({ ...defaultLevainState.patch, instrumentId: 'cello' }),
            };
            const captured = captureOfflineLevain({ deviceId: 'device-a', device, state: null });

            await prepareOfflineLevain({ deviceId: 'device-a', port, captured });

            expect(postedBeforeBankLoad).toContainEqual({ type: 'cc', cc: 1, value: 25 });
            expect(postedBeforeBankLoad).toContainEqual({ type: 'cc', cc: 11, value: 51 });
            expect(postedBeforeBankLoad).toContainEqual({ type: 'cc', cc: 2, value: 89 });
            expect(postedBeforeBankLoad).toContainEqual({ type: 'param', name: 'tone', value: 0.85 });
            expect(postedBeforeBankLoad).toContainEqual({ type: 'param', name: 'attack', value: 0.65 });
            expect(postedBeforeBankLoad).toContainEqual({ type: 'param', name: 'release', value: 0.15 });
            expect(postedBeforeBankLoad.findLast((m) => m.name === 'humanize_amount')?.value).toBe(0.25);
            expect(postedBeforeBankLoad.findLast((m) => m.name === 'humanize')?.value).toBeCloseTo(0.1);
            expect(postedBeforeBankLoad.some((m) => m.name === 'mic_1_volume' && m.value === 0.8)).toBe(false);

            expect(posted.findLast((m) => m.name === 'mic_2_volume')?.value).toBeCloseTo(0.6);
            expect(posted.findLast((m) => m.name === 'mic_1_volume')?.value).toBe(0.8);
        });

        it('skips Space when the loaded offline bank has no room mic', async () => {
            const { port, posted } = fakePort();
            mocks.autoLoadLevainSamples.mockResolvedValueOnce(['close', 'decca-tree']);
            const device = {
                parameterValues: { macroSpace: 0.8 },
                deviceState: toLevainDeviceState(defaultLevainState.patch),
            };
            const captured = captureOfflineLevain({ deviceId: 'device-a', device, state: null });

            await prepareOfflineLevain({ deviceId: 'device-a', port, captured });

            expect(posted.findLast((m) => m.name === 'mic_0_volume')?.value).toBe(0.8);
            expect(posted.filter((m) => m.name === 'mic_2_volume')).toHaveLength(1);
        });

        it('sends no macro messages when an older project has no saved macro keys', async () => {
            const { port, posted } = fakePort();
            mocks.autoLoadLevainSamples.mockResolvedValueOnce(['close', 'decca-tree', 'room']);
            const device = {
                parameterValues: { humanize: 0.35, mic0Volume: 0.66, mic2Volume: 0.22 },
                deviceState: toLevainDeviceState(defaultLevainState.patch),
            };
            const captured = captureOfflineLevain({ deviceId: 'device-a', device, state: null });

            await prepareOfflineLevain({ deviceId: 'device-a', port, captured });

            expect(posted.some((m) => m.type === 'cc')).toBe(false);
            const macroNames = new Set(['humanize', 'tone', 'attack', 'release']);
            expect(posted.some((m) => m.name !== undefined && macroNames.has(m.name))).toBe(false);
            expect(posted.findLast((m) => m.name === 'mic_0_volume')?.value).toBe(0.66);
            expect(posted.findLast((m) => m.name === 'mic_2_volume')?.value).toBe(0.22);
        });
    });
});
