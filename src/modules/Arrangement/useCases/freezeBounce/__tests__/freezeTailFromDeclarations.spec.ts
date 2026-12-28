import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cacheAudioBuffer, engineSampleRateOf } from '#/modules/AudioEngine/useCases';
import { modulationStore } from '#/modules/Automation/stores';
import { setModulationDependencies } from '#/modules/Automation/useCases';
import { defaultExternalPluginTailState, externalPluginTailStore } from '#/modules/PluginHost/stores';
import { refreshExternalPluginTails } from '#/modules/PluginHost/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { decayToRt60Seconds } from '#/utils/reverbDecayLaw';

import { createTrack } from '../../../models/Track';
import { updateTrack } from '../../../repositories/track/updateTrack';
import { trackStore } from '../../../stores/trackStore';
import { cancelFreezeTrack } from '../cancelFreezeTrack';
import { digestFreezePrintInput } from '../digestFreezePrintInput';
import { activeFreezeTasks, freezeTrack } from '../freezeTrack';
import { renderTrackOffline } from '../renderOffline';

vi.mock('../../../repositories/track/updateTrack', () => ({ updateTrack: vi.fn() }));
vi.mock('../digestFreezePrintInput', () => ({
    digestFreezePrintInput: vi.fn().mockReturnValue('mock-hash'),
}));
vi.mock('../renderOffline', () => ({ renderTrackOffline: vi.fn() }));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));
vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/PluginHost/useCases')>()),
    refreshExternalPluginTails: vi.fn(async () => {}),
}));

// The real tail machinery runs — that it is the *same* machinery the export
// path evaluates is the whole claim of this file, so stubbing it would prove
// nothing. Only the two I/O helpers freeze needs are replaced.
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    cacheAudioBuffer: vi.fn(),
    getCompensationDelay: vi.fn(() => 0),
    // The engine's rate is a diagnostics reading the spec does not stage; each case says what it is.
    engineSampleRateOf: vi.fn((): number | null => null),
}));

const transportMock = vi.hoisted<{ value: { tempo: number } | null }>(() => ({ value: { tempo: 120 } }));
vi.mock('#/modules/Transport/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/stores')>()),
    transportStore: {
        get value() {
            return transportMock.value;
        },
    },
}));

const renderedBuffer = { sampleRate: 48_000, numberOfChannels: 2 } as AudioBuffer;

type FrozenRenderSettings = { tailLengthSeconds: number };

/** The `renderSettings` freeze wrote, read back off the `updateTrack` updater. */
function readRecordedRenderSettings(): FrozenRenderSettings {
    const calls = vi.mocked(updateTrack).mock.calls;
    for (let index = calls.length - 1; index >= 0; index--) {
        const updater = calls[index]![1];
        const next = updater(createTrack({ id: 't1', name: 'Track', kind: 'midi' }));
        const settings = next.freezeState.renderSettings;
        if (settings) {
            return settings;
        }
    }
    throw new Error('freeze recorded no render settings');
}

/** Tail seconds freeze asked the render for. */
function readRequestedTailSeconds(): number {
    const call = vi.mocked(renderTrackOffline).mock.calls.at(-1);
    if (!call) {
        throw new Error('freeze started no render');
    }
    return call[3]?.tailSeconds ?? 0;
}

function seedTrackWithDevice(deviceType: string, parameterValues: Record<string, number> = {}) {
    const track = createTrack({ id: 't1', name: 'Track', kind: 'midi' });
    track.clips = [
        {
            id: 'c1',
            trackId: 't1',
            name: 'Clip',
            startBeat: 0,
            endBeat: 4,
            type: 'midi',
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '#fff',
            locked: false,
            muted: false,
        },
    ];
    track.devices = [{ id: 'd1', type: deviceType, name: deviceType, bypassed: false, parameterValues }];
    trackStore.set({ tracks: [track], selectedTrackId: null });
}

/**
 * Freeze used to size its tail from a substring test on the device type
 * (`includes('reverb') || includes('delay')` → 8 beats, else 4), which is
 * disconnected from the declarations every other render path evaluates. The
 * Dutch Oven is the plain example: it is the ProofChamber reverb and its id
 * contains neither word, so it scored the short tail.
 */
describe('freeze sizes its tail from device tail declarations', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        trackStore.set({ tracks: [], selectedTrackId: null });
        transportMock.value = { tempo: 120 };
        activeFreezeTasks.clear();
        vi.mocked(renderTrackOffline).mockResolvedValue(renderedBuffer);
    });

    it('sizes a freeze from its captured release mapping even if the rack changes during refresh', async () => {
        seedTrackWithDevice('builtin-synth', { release: 0.3 });
        setModulationDependencies({
            updateDeviceParam: () => {},
            getPluginParamRange: (deviceType, paramId) => {
                if (deviceType === 'builtin-synth' && paramId === 'release') {
                    return { min: 0.001, max: 5, defaultValue: 0.3, automatable: true };
                }
                return null;
            },
            quantiseValue: ({ value }) => value,
        });
        const rack = [
            {
                id: 'lfo',
                name: 'Release',
                trackId: 't1',
                kind: 'lfo' as const,
                config: { kind: 'lfo' as const, waveform: 'square' as const, rate: 2, sync: true, phase: 0, depth: 1 },
                mappings: [{ targetTrackId: 't1', targetDeviceId: 'd1', targetParamId: 'release', amount: 1 }],
                enabled: true,
            },
        ];
        modulationStore.set({ modulators: rack });
        vi.mocked(refreshExternalPluginTails).mockImplementationOnce(async () => {
            modulationStore.set({ modulators: [] });
        });
        try {
            await freezeTrack('t1');
            expect(readRequestedTailSeconds()).toBe(5);
            const options = vi.mocked(renderTrackOffline).mock.calls.at(-1)?.[3];
            expect(options?.captured?.source.session?.modulators).toEqual(rack);
        } finally {
            modulationStore.set({ modulators: [] });
        }
    });

    it('reserves a long Dutch Oven decay the substring test could not see', async () => {
        // `decay` is normalised, and the law carries the top of the knob out to
        // tens of seconds. This is the case that loses audio: the device id
        // contains neither "reverb" nor "delay", so it scored the *short* tail.
        seedTrackWithDevice('dutch-oven', { decay: 0.9 });

        await freezeTrack('t1');

        const declaredSeconds = decayToRt60Seconds(0.9);
        expect(readRequestedTailSeconds()).toBeCloseTo(declaredSeconds, 6);
        expect(readRecordedRenderSettings().tailLengthSeconds).toBeCloseTo(declaredSeconds, 6);

        // The old heuristic gave this device 4 beats — 2 s at 120 BPM — so the
        // reverb was cut off with most of its decay unrendered.
        expect(declaredSeconds).toBeGreaterThan(2);
    });

    it('reserves the Dutch Oven’s declared decay at its default setting', async () => {
        seedTrackWithDevice('dutch-oven');

        await freezeTrack('t1');

        expect(readRecordedRenderSettings().tailLengthSeconds).toBeCloseTo(decayToRt60Seconds(0.5), 6);
    });

    it('reserves the same seconds regardless of tempo', async () => {
        seedTrackWithDevice('dutch-oven');
        await freezeTrack('t1');
        const atSlowTempo = readRecordedRenderSettings().tailLengthSeconds;

        vi.clearAllMocks();
        vi.mocked(renderTrackOffline).mockResolvedValue(renderedBuffer);
        transportMock.value = { tempo: 180 };
        seedTrackWithDevice('dutch-oven');
        await freezeTrack('t1');

        // A tail measured in beats shrinks as the session speeds up, so the same
        // reverb lost about a third of its decay at 180 BPM. A declared tail is
        // a duration, and durations do not move with tempo.
        expect(readRecordedRenderSettings().tailLengthSeconds).toBeCloseTo(atSlowTempo, 6);
    });

    it('reserves nothing past the content for a chain that declares no tail', async () => {
        seedTrackWithDevice('builtin-eq');

        await freezeTrack('t1');

        expect(readRequestedTailSeconds()).toBe(0);
        expect(readRecordedRenderSettings().tailLengthSeconds).toBe(0);
    });

    it('renders the content region itself, leaving the tail to the render’s own tail input', async () => {
        seedTrackWithDevice('dutch-oven');

        await freezeTrack('t1');

        const call = vi.mocked(renderTrackOffline).mock.calls.at(-1)!;
        // Start and end are the clip bounds; the tail is seconds, not beats
        // bolted onto `endBeat`, so a tempo map cannot distort it.
        expect(call[1]).toBe(0);
        expect(call[2]).toBe(4);
    });

    it('sizes a hosted plugin’s tail from the figure the refresh just read, not the load-time one', async () => {
        const track = createTrack({ id: 't1', name: 'Track', kind: 'midi' });
        track.clips = [
            {
                id: 'c1',
                trackId: 't1',
                name: 'Clip',
                startBeat: 0,
                endBeat: 4,
                type: 'midi',
                fadeInBeats: 0,
                fadeOutBeats: 0,
                gain: 1,
                color: '#fff',
                locked: false,
                muted: false,
            },
        ];
        track.devices = [
            {
                id: 'd1',
                type: 'external-plugin',
                name: 'Reverb',
                bypassed: false,
                parameterValues: {},
                externalPluginId: 'reverb',
                externalInstanceId: 'inst-1',
            },
        ];
        trackStore.set({ tracks: [track], selectedTrackId: null });
        vi.mocked(engineSampleRateOf).mockReturnValue(48_000);
        externalPluginTailStore.set({ tailSamplesByInstanceId: { 'inst-1': 96_000 } });
        // The preset was switched to a longer decay after load; only the refresh sees it.
        vi.mocked(refreshExternalPluginTails).mockImplementationOnce(async () => {
            externalPluginTailStore.set({ tailSamplesByInstanceId: { 'inst-1': 240_000 } });
        });

        try {
            await freezeTrack('t1');

            expect(readRequestedTailSeconds()).toBeCloseTo(5, 9);
        } finally {
            externalPluginTailStore.set(defaultExternalPluginTailState);
            vi.mocked(engineSampleRateOf).mockReturnValue(null);
        }
    });

    describe('while the hosted tail refresh is pending', () => {
        function seedHostedReverbTrack() {
            seedTrackWithDevice('external-plugin');
            const track = trackStore.value!.tracks[0]!;
            track.devices = [
                {
                    ...track.devices[0]!,
                    name: 'Reverb',
                    externalPluginId: 'reverb',
                    externalInstanceId: 'inst-1',
                },
            ];
            vi.mocked(engineSampleRateOf).mockReturnValue(48_000);
            externalPluginTailStore.set({ tailSamplesByInstanceId: { 'inst-1': 96_000 } });
        }

        function holdRefresh(): () => void {
            let release: () => void = () => {};
            const pending = new Promise<void>((resolve) => {
                release = resolve;
            });
            vi.mocked(refreshExternalPluginTails).mockImplementationOnce(() => pending);
            return release;
        }

        afterEach(() => {
            externalPluginTailStore.set(defaultExternalPluginTailState);
            vi.mocked(engineSampleRateOf).mockReturnValue(null);
            vi.mocked(digestFreezePrintInput).mockReturnValue('mock-hash');
        });

        it('starts no render until the refresh settles, then sizes the tail from the figure it wrote', async () => {
            seedHostedReverbTrack();
            const release = holdRefresh();

            const frozen = freezeTrack('t1');
            await vi.waitFor(() => expect(refreshExternalPluginTails).toHaveBeenCalled());

            expect(renderTrackOffline).not.toHaveBeenCalled();

            externalPluginTailStore.set({ tailSamplesByInstanceId: { 'inst-1': 240_000 } });
            release();

            expect(await frozen).toBe(true);
            expect(renderTrackOffline).toHaveBeenCalledTimes(1);
            expect(readRequestedTailSeconds()).toBeCloseTo(5, 9);
        });

        it('drops a freeze cancelled during the refresh without starting a render', async () => {
            seedHostedReverbTrack();
            const release = holdRefresh();

            const frozen = freezeTrack('t1');
            await vi.waitFor(() => expect(refreshExternalPluginTails).toHaveBeenCalled());

            cancelFreezeTrack('t1');
            release();

            expect(await frozen).toBe(false);
            expect(renderTrackOffline).not.toHaveBeenCalled();
        });

        it('commits nothing when the track is edited while the refresh is pending', async () => {
            seedHostedReverbTrack();
            const release = holdRefresh();

            const frozen = freezeTrack('t1');
            await vi.waitFor(() => expect(refreshExternalPluginTails).toHaveBeenCalled());

            vi.mocked(digestFreezePrintInput).mockReturnValue('edited-hash');
            release();

            expect(await frozen).toBe(false);
            expect(cacheAudioBuffer).not.toHaveBeenCalled();
            expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('changed'), 'error');
        });
    });
});
