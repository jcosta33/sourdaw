import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { Container } from '#/infra/di/Container';
import { defaultSoloModeState, soloModeStore, trackStore, type Track } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { getAudioTime } from '#/modules/AudioEngine/useCases';
import { defaultGrooveTemplateState, grooveTemplateStore } from '#/modules/MIDI/stores';
import { assignGrooveTemplate, createGrooveTemplate } from '#/modules/MIDI/useCases';
import { transportStore } from '#/modules/Transport/stores';

import { type Step, type ToasterKit, createDefaultKit } from '../../models/ToasterKit';
import { toasterStore, defaultToasterState } from '../../stores/toasterStore';
import { cancelScheduledToasterHits } from '../cancelScheduledToasterHits';
import { projectToasterStepEvents } from '../projectToasterStepEvents';
import { releaseToasterNotes } from '../releaseToasterNotes';
import { scheduleToasterHit } from '../scheduleToasterHit';
import { startSequencer } from '../startSequencer';
import { stopSequencer } from '../stopSequencer';
import { TOASTER_ENGINE_MAP } from '../toasterEngineMap';

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        resolveStoredControllerHosting: actual.resolveStoredControllerHosting,
        findPadOutputHost: actual.findPadOutputHost,
        hasPadOutputHost: actual.hasPadOutputHost,
        findMidiTransformDevice: actual.findMidiTransformDevice,
        isMidiTransformDevice: actual.isMidiTransformDevice,
        builtinSynthVoice: { read: vi.fn() },
        startFaustNote: vi.fn(),
        takesCarriedNativeNotes: vi.fn(() => false),
        writeNativeBuiltinParameters: vi.fn(),
        getAudioTime: vi.fn(() => 0),
        applyNoteExpression: vi.fn(),
        AudioEngineToken: {},
        readAudioEngine: vi.fn(),
        getCompensationDelay: vi.fn(),
        getDefaultBendRangeSemitones: vi.fn(),
        getFactoryDrumKitByIndex: vi.fn(),
        isDeviceCarriedByNativeSession: () => false,
        sendNativeLiveMidiChannel: () => Promise.resolve(true),
        releaseNativeLiveHolds: () => Promise.resolve(),
        discardNativeLiveHoldReleases: () => Promise.resolve(),
        sendNativeLiveMidiControl: () => Promise.resolve(true),
        sendNativeLiveMidiNote: () => Promise.resolve(true),
        isBypassedNoteReceiver: actual.isBypassedNoteReceiver,
        resolveDrumKitBy: actual.resolveDrumKitBy,
        resolveDrumKitOutputGain: actual.resolveDrumKitOutputGain,
        resolveDrumKitVoice: actual.resolveDrumKitVoice,
        readSoloWithheldPadIndexes: actual.readSoloWithheldPadIndexes,
        resolveLiveNoteControls: actual.resolveLiveNoteControls,
        resolveNoteReceivingInstrument: actual.resolveNoteReceivingInstrument,
    };
});

vi.mock('../scheduleToasterHit', () => ({
    scheduleToasterHit: vi.fn(),
}));

vi.mock('../cancelScheduledToasterHits', () => ({
    cancelScheduledToasterHits: vi.fn(),
}));

vi.mock('../releaseToasterNotes', () => ({
    releaseToasterNotes: vi.fn(),
}));

const DEVICE = 'seq-device';
const OTHER = 'other-device';

function activeStep(overrides: Partial<Step> = {}): Step {
    return {
        active: true,
        velocity: 1,
        probability: 1,
        microTiming: 0,
        retriggerCount: 0,
        condition: 'always',
        paramLocks: {},
        ...overrides,
    };
}

function kitWithStep(step: Step): ToasterKit {
    const kit = createDefaultKit();
    // Single-step pattern on pad 0 so the first tick fires deterministically.
    kit.patterns = [
        {
            id: 'A1',
            name: 'A1',
            stepsPerBar: 1,
            bars: 1,
            tracks: [{ padIndex: 0, steps: [step] }],
        },
    ];
    kit.activePatternId = 'A1';
    return kit;
}

function seedDevice(deviceId: string, step: Step): void {
    toasterStore.set({
        ...toasterStore.value,
        [deviceId]: { ...defaultToasterState, kit: kitWithStep(step) },
    });
}

function seedDeviceWithPattern(
    deviceId: string,
    steps: Step[],
    options: { stepsPerBar?: number; swing?: number; modalVoicing?: ToasterKit['modalVoicing'] } = {}
): ToasterKit {
    const kit = createDefaultKit();
    kit.swing = options.swing ?? 0;
    if (options.modalVoicing === 'named') {
        kit.modalVoicing = options.modalVoicing;
    }
    kit.patterns = [
        {
            id: 'A1',
            name: 'A1',
            stepsPerBar: options.stepsPerBar ?? 4,
            bars: 1,
            tracks: [{ padIndex: 0, steps, stepsOverride: steps.length }],
        },
    ];
    kit.activePatternId = 'A1';
    toasterStore.set({
        ...toasterStore.value,
        [deviceId]: { ...defaultToasterState, kit },
    });
    return kit;
}

describe('startSequencer', () => {
    beforeEach(() => {
        Container.clear();
        vi.useFakeTimers();
        vi.mocked(getAudioTime).mockReturnValue(0);
        vi.clearAllMocks();
        toasterStore.set({});
        grooveTemplateStore.set(structuredClone(defaultGrooveTemplateState));
        transportStore.set({ ...transportStore.value!, tempo: 120 });
    });

    afterEach(() => {
        stopSequencer(DEVICE);
        stopSequencer(OTHER);
        vi.useRealTimers();
        toasterStore.set({});
    });

    it('reads the audio clock when starting', () => {
        seedDevice(DEVICE, activeStep({ active: false }));
        startSequencer(DEVICE, 120);
        stopSequencer(DEVICE);

        expect(getAudioTime).toHaveBeenCalled();
    });

    it('adapts the MIDI-owned pattern groove into live trigger timing and dynamics', () => {
        const kit = kitWithStep(activeStep());
        kit.patterns[0]!.stepsPerBar = 16;
        toasterStore.set({
            ...toasterStore.value,
            [DEVICE]: { ...defaultToasterState, kit },
        });
        createGrooveTemplate({
            id: 'live-pocket',
            name: 'Live pocket',
            subdivision: '1/16',
            slots: [{ index: 0, timingOffset: 0.2, dynamicsOffset: -0.1 }],
            provenance: { type: 'user', sourceId: 'test' },
        });
        assignGrooveTemplate({
            consumerType: 'toaster-pattern',
            consumerId: 'groove-consumer:seq-device:A1',
            templateId: 'live-pocket',
            amount: 1,
        });

        startSequencer(DEVICE, 120);

        expect(scheduleToasterHit).toHaveBeenCalledWith(
            expect.objectContaining({
                deviceId: DEVICE,
                padIndex: 0,
                velocity: 114,
                targetTimeSeconds: 0.025,
            })
        );
    });

    it('plays the effective B step at the midpoint and keeps A as the groove identity', () => {
        const kit = kitWithStep(activeStep({ active: false }));
        kit.patterns[0]!.stepsPerBar = 16;
        kit.patterns.push({
            id: 'B1',
            name: 'Pattern B1',
            stepsPerBar: 16,
            bars: 1,
            tracks: [{ padIndex: 0, steps: [activeStep({ soundLock: 'snare-808' })] }],
        });
        kit.morph = { enabled: true, targetPatternId: 'B1', position: 0.5 };
        toasterStore.set({ [DEVICE]: { ...defaultToasterState, kit } });
        createGrooveTemplate({
            id: 'morph-groove',
            name: 'Morph groove',
            subdivision: '1/16',
            slots: [{ index: 0, timingOffset: 0.2, dynamicsOffset: 0 }],
            provenance: { type: 'user', sourceId: 'test' },
        });
        assignGrooveTemplate({
            consumerType: 'toaster-pattern',
            consumerId: `groove-consumer:${DEVICE}:A1`,
            templateId: 'morph-groove',
            amount: 1,
        });

        startSequencer(DEVICE, 120);

        expect(scheduleToasterHit).toHaveBeenCalledWith(
            expect.objectContaining({
                deviceId: DEVICE,
                padIndex: 0,
                targetTimeSeconds: 0.025,
                padParams: expect.arrayContaining([expect.objectContaining({ name: 'engineType' })]),
            })
        );
    });

    // Regression — tick must trigger and route locks to ITS OWN deviceId, not
    // the first toaster device. Previously triggers used the sequencer's id but
    // sound/param locks were routed to getFirstToasterDeviceId(), so instance B
    // drove instance A's worklet.
    it('routes the sound-lock engine swap to its own deviceId', () => {
        seedDevice(OTHER, activeStep({ active: false })); // a "first" device that must not be touched
        seedDevice(DEVICE, activeStep({ soundLock: 'snare-808' }));

        startSequencer(DEVICE, 120);

        const scheduled = vi.mocked(scheduleToasterHit).mock.calls[0]?.[0];
        expect(scheduled?.deviceId).toBe(DEVICE);
        expect(scheduled?.padIndex).toBe(0);
        expect(scheduled?.velocity).toBe(127);
        expect(scheduled?.padParams?.some((param) => param.name === 'engineType')).toBe(true);
        // #4636: the engine swap rides the per-hit overlay — the pad's own
        // engine returns for the next hit with no restore write.
        expect(scheduled).not.toHaveProperty('restoreEngineType');
    });

    // Regression (Fix #4) — for a delayed (microtiming) sound-locked step the
    // engine swap must ride inside the deferred fire, not mutate the shared slot
    // before the delay. So no swap happens until the delay elapses.
    it('queues delayed sound locks on the audio clock without waiting for a main-thread timer', () => {
        seedDevice(DEVICE, activeStep({ soundLock: 'snare-808', microTiming: 0.4 }));

        startSequencer(DEVICE, 120);

        const scheduled = vi
            .mocked(scheduleToasterHit)
            .mock.calls.find(([input]) => input.targetTimeSeconds === 0.8)?.[0];
        expect(scheduled?.deviceId).toBe(DEVICE);
        expect(scheduled?.padIndex).toBe(0);
        expect(scheduled?.velocity).toBe(127);
        expect(scheduled?.padParams?.some((param) => param.name === 'engineType')).toBe(true);
        expect(scheduled).not.toHaveProperty('restoreEngineType');
    });

    // Regression (Fix #2) — microtiming/retrigger fires scheduled by a tick must
    // be cancelled by stopSequencer; otherwise ghost hits land after Stop.
    it('releases worklet-queued hits on stop so no ghost hit survives', () => {
        seedDevice(DEVICE, activeStep({ microTiming: 0.4, retriggerCount: 3 }));

        startSequencer(DEVICE, 120);
        const scheduledBeforeStop = vi.mocked(scheduleToasterHit).mock.calls.length;
        expect(scheduledBeforeStop).toBeGreaterThan(0);

        stopSequencer(DEVICE);
        vi.advanceTimersByTime(5000); // would have fired the ghost hits

        expect(releaseToasterNotes).toHaveBeenCalledWith(DEVICE);
        expect(scheduleToasterHit).toHaveBeenCalledTimes(scheduledBeforeStop);
    });

    it('queues fill-conditioned hits at their projected time even before fill is active', () => {
        seedDevice(DEVICE, activeStep({ condition: 'fill', microTiming: -0.25 }));

        startSequencer(DEVICE, 120);

        expect(scheduleToasterHit).toHaveBeenCalledWith(
            expect.objectContaining({
                deviceId: DEVICE,
                fillCondition: 'fill',
                targetTimeSeconds: 0,
            })
        );
    });

    it('cancels queued lookahead when tempo changes before projecting the replacement', () => {
        seedDevice(DEVICE, activeStep());
        startSequencer(DEVICE, 120);
        vi.mocked(getAudioTime).mockReturnValue(2);

        transportStore.set({ ...transportStore.value!, tempo: 90 });
        vi.advanceTimersByTime(2000);

        expect(cancelScheduledToasterHits).toHaveBeenCalledWith(DEVICE);
    });

    it('anchors lookahead hits to logical tick deadlines when a callback runs late', () => {
        const kit = kitWithStep(activeStep());
        kit.patterns[0]!.stepsPerBar = 16;
        kit.patterns[0]!.tracks[0]!.steps = Array.from({ length: 16 }, () => activeStep());
        toasterStore.set({
            ...toasterStore.value,
            [DEVICE]: { ...defaultToasterState, kit },
        });

        startSequencer(DEVICE, 120);
        vi.mocked(scheduleToasterHit).mockClear();
        vi.mocked(getAudioTime).mockReturnValue(0.175);

        vi.advanceTimersByTime(125);

        expect(scheduleToasterHit).toHaveBeenCalledWith(
            expect.objectContaining({
                deviceId: DEVICE,
                targetTimeSeconds: 0.25,
            })
        );
    });

    it('skips genuinely missed deadlines and schedules the first future step', () => {
        const kit = kitWithStep(activeStep());
        kit.patterns[0]!.stepsPerBar = 16;
        kit.patterns[0]!.tracks[0]!.steps = Array.from({ length: 16 }, () => activeStep());
        toasterStore.set({
            ...toasterStore.value,
            [DEVICE]: { ...defaultToasterState, kit },
        });

        startSequencer(DEVICE, 120);
        vi.mocked(scheduleToasterHit).mockClear();
        vi.mocked(getAudioTime).mockReturnValue(0.4);

        vi.advanceTimersByTime(125);

        expect(scheduleToasterHit).toHaveBeenCalledTimes(1);
        expect(scheduleToasterHit).toHaveBeenCalledWith(
            expect.objectContaining({
                deviceId: DEVICE,
                targetTimeSeconds: 0.5,
            })
        );
    });

    it('applies parameter locks to every retrigger hit without leaking to a subsequent unlocked step', () => {
        seedDeviceWithPattern(DEVICE, [
            activeStep({
                retriggerCount: 2,
                paramLocks: { tune: 7, filterCutoff: 1200, _internalMeta: 99 },
            }),
            activeStep({ retriggerCount: 1, paramLocks: {} }),
        ]);

        startSequencer(DEVICE, 120);

        const calls = vi.mocked(scheduleToasterHit).mock.calls.map(([input]) => input);
        expect(calls).toHaveLength(5);

        const lockedHits = calls.slice(0, 3);
        const expectedLocks = [
            { name: 'tune', value: 7 },
            { name: 'filterCutoff', value: 1200 },
        ];
        expect(lockedHits.map((hit) => hit.padParams)).toEqual([expectedLocks, expectedLocks, expectedLocks]);
        expect(lockedHits.map((hit) => hit.velocity)).toEqual([127, 112, 97]);
        expect(lockedHits[0]?.targetTimeSeconds).toBeCloseTo(0, 10);
        expect(lockedHits[1]?.targetTimeSeconds).toBeCloseTo(1 / 6, 10);
        expect(lockedHits[2]?.targetTimeSeconds).toBeCloseTo(2 / 6, 10);

        const unlockedHits = calls.slice(3, 5);
        expect(unlockedHits.map((hit) => hit.padParams)).toEqual([[], []]);
        expect(unlockedHits[0]?.targetTimeSeconds).toBeCloseTo(0.5, 10);
        expect(unlockedHits[1]?.targetTimeSeconds).toBeCloseTo(0.75, 10);
    });

    it.each([
        ['snare-808', undefined, 15],
        ['modal-metal', 'named', 31],
        ['modal-metal', undefined, 7],
    ] as const)(
        'applies %s to every retrigger (modal voicing: %s) and leaves the next step unlocked',
        (soundLock, modalVoicing, engineId) => {
            seedDeviceWithPattern(
                DEVICE,
                [activeStep({ retriggerCount: 3, soundLock }), activeStep({ retriggerCount: 0 })],
                { modalVoicing }
            );

            startSequencer(DEVICE, 120);

            const calls = vi.mocked(scheduleToasterHit).mock.calls.map(([input]) => input);
            expect(calls).toHaveLength(5);

            const expectedSoundLock = [{ name: 'engineType', value: engineId }];
            const lockedHits = calls.slice(0, 4);
            expect(lockedHits.map((hit) => hit.padParams)).toEqual([
                expectedSoundLock,
                expectedSoundLock,
                expectedSoundLock,
                expectedSoundLock,
            ]);
            for (const hit of lockedHits) {
                expect(hit).not.toHaveProperty('restoreEngineType');
            }
            expect(calls[4]?.padParams).toEqual([]);
        }
    );

    it('preserves combined parameter locks, sound lock, and shared projection timing/velocity parity on every retrigger hit', () => {
        const lockedStep = activeStep({
            velocity: 0.9,
            microTiming: 0.1,
            retriggerCount: 2,
            condition: 'fill',
            paramLocks: { tune: -5, decay: 0.25 },
            soundLock: 'clap',
        });
        seedDeviceWithPattern(DEVICE, [activeStep({ active: false }), lockedStep], { stepsPerBar: 4, swing: 0.5 });

        const projection = projectToasterStepEvents({
            deviceId: DEVICE,
            patternId: 'A1',
            stepsPerBar: 4,
            loopLengthBeats: 2,
            padIndex: 0,
            stepIndex: 1,
            step: lockedStep,
            swing: 0.5,
        });
        expect(projection.ok).toBe(true);
        if (!projection.ok) {
            return;
        }

        startSequencer(DEVICE, 120);

        const calls = vi.mocked(scheduleToasterHit).mock.calls.map(([input]) => input);
        expect(calls).toHaveLength(projection.hits.length);

        const expectedCombinedLocks = [
            { name: 'tune', value: -5 },
            { name: 'decay', value: 0.25 },
            { name: 'engineType', value: TOASTER_ENGINE_MAP.clap },
        ];
        for (const [index, hit] of projection.hits.entries()) {
            const scheduled = calls[index];
            const expectedSeconds = (hit.startBeat + hit.loopOffsetBeats) * (60 / 120);
            expect(scheduled?.deviceId).toBe(DEVICE);
            expect(scheduled?.padIndex).toBe(0);
            expect(scheduled?.velocity).toBe(hit.velocity);
            expect(scheduled?.targetTimeSeconds).toBeCloseTo(expectedSeconds, 10);
            expect(scheduled?.fillCondition).toBe('fill');
            expect(scheduled?.padParams).toEqual(expectedCombinedLocks);
        }
    });

    it('ignores unknown and prototype-inherited soundLock values while preserving valid paramLocks on every retrigger hit', () => {
        const unknownSoundLockStep = activeStep({ retriggerCount: 1, paramLocks: { tune: 4 } });
        Reflect.set(unknownSoundLockStep, 'soundLock', 'unknown-engine');
        const protoSoundLockStep = activeStep({ retriggerCount: 1, paramLocks: { decay: 0.3 } });
        Reflect.set(protoSoundLockStep, 'soundLock', 'toString');
        seedDeviceWithPattern(DEVICE, [unknownSoundLockStep, protoSoundLockStep]);

        startSequencer(DEVICE, 120);

        const calls = vi.mocked(scheduleToasterHit).mock.calls.map(([input]) => input);
        expect(calls).toHaveLength(4);
        expect(calls.slice(0, 2).map((hit) => hit.padParams)).toEqual([
            [{ name: 'tune', value: 4 }],
            [{ name: 'tune', value: 4 }],
        ]);
        expect(calls.slice(2, 4).map((hit) => hit.padParams)).toEqual([
            [{ name: 'decay', value: 0.3 }],
            [{ name: 'decay', value: 0.3 }],
        ]);
    });

    it('applies a zero-indexed soundLock engine to every retrigger hit', () => {
        expect(TOASTER_ENGINE_MAP['kick-analog']).toBe(0);
        seedDeviceWithPattern(DEVICE, [
            activeStep({ retriggerCount: 2, soundLock: 'kick-analog' }),
            activeStep({ active: false }),
        ]);

        startSequencer(DEVICE, 120);

        const calls = vi.mocked(scheduleToasterHit).mock.calls.map(([input]) => input);
        expect(calls).toHaveLength(3);
        const expectedZeroEngine = [{ name: 'engineType', value: 0 }];
        expect(calls.map((hit) => hit.padParams)).toEqual([expectedZeroEngine, expectedZeroEngine, expectedZeroEngine]);
    });
});

// A gated pad's hit would still reach the kit's shared effects through a folder
// that a soloed pad keeps open. The planner and the stores are the real ones.
describe('sequencer pads under solo', () => {
    const PADS = [0, 1, 2];

    function kitTracks(kitId: string, deviceId: string): Track[] {
        const track = (id: string, kind: Track['kind'], over: Partial<Track>): Track => ({
            ...createTrack({ id, name: id, kind, withoutDefaultDevice: true }),
            ...over,
        });
        return [
            track(kitId, 'folder', {
                devices: [{ id: deviceId, name: 'Toaster', type: 'toaster', bypassed: false, parameterValues: {} }],
            }),
            ...PADS.map((pad) => track(`${kitId}-pad-${pad}`, 'midi', { parentId: kitId, outputId: kitId })),
        ];
    }

    function publish({
        soloed = [],
        soloSafe = [],
        disabled = [],
    }: {
        soloed?: string[];
        soloSafe?: string[];
        disabled?: string[];
    }): void {
        const tracks = [...kitTracks('kit', DEVICE), ...kitTracks('second-kit', OTHER)].map((track) => ({
            ...track,
            soloed: soloed.includes(track.id),
            soloSafe: soloSafe.includes(track.id),
            disabled: disabled.includes(track.id),
        }));
        trackStore.set({ tracks, selectedTrackId: null, ghostClips: [] });
    }

    function seedSequencer(deviceId: string): void {
        const kit = kitWithStep(activeStep());
        kit.patterns[0]!.tracks = PADS.map((padIndex) => ({ padIndex, steps: [activeStep()] }));
        toasterStore.set({ ...toasterStore.value, [deviceId]: { ...defaultToasterState, kit } });
    }

    /** The pads handed a hit for this kit since the mock was last cleared. */
    function scheduledPads(deviceId: string): number[] {
        const hits = vi.mocked(scheduleToasterHit).mock.calls.map(([input]) => input);
        const pads = hits.filter((hit) => hit.deviceId === deviceId).map((hit) => hit.padIndex);
        return [...new Set(pads)].sort((left, right) => left - right);
    }

    beforeEach(() => {
        Container.clear();
        vi.useFakeTimers();
        vi.clearAllMocks();
        vi.mocked(getAudioTime).mockReturnValue(0);
        toasterStore.set({});
        soloModeStore.set(defaultSoloModeState);
        grooveTemplateStore.set(structuredClone(defaultGrooveTemplateState));
        transportStore.set({ ...transportStore.value!, tempo: 120 });
        seedSequencer(DEVICE);
        seedSequencer(OTHER);
    });

    afterEach(() => {
        stopSequencer(DEVICE);
        stopSequencer(OTHER);
        vi.useRealTimers();
        toasterStore.set({});
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    it.each([
        { name: 'one pad is soloed', soloed: ['kit-pad-1'], pads: [1] },
        { name: 'nothing is soloed', soloed: [], pads: [0, 1, 2] },
        { name: 'the kit folder is soloed', soloed: ['kit'], pads: [0, 1, 2] },
    ])('schedules the audible pads when $name', ({ soloed, pads }) => {
        publish({ soloed });

        startSequencer(DEVICE, 120);

        expect(scheduledPads(DEVICE)).toEqual(pads);
    });

    it.each([
        { name: 'another pad is soloed', soloed: ['kit-pad-1'], soloSafe: [], pads: [1] },
        { name: 'nothing is soloed', soloed: [], soloSafe: [], pads: [0, 1, 2] },
        { name: 'the kit folder is soloed', soloed: ['kit'], soloSafe: [], pads: [0, 1, 2] },
        { name: 'the kit folder is Solo Safe', soloed: ['kit-pad-1'], soloSafe: ['kit'], pads: [0, 1, 2] },
    ])('schedules pads $pads with pad 0 disabled when $name', ({ soloed, soloSafe, pads }) => {
        publish({ soloed, soloSafe, disabled: ['kit-pad-0'] });

        startSequencer(DEVICE, 120);

        expect(scheduledPads(DEVICE)).toEqual(pads);
    });

    it('returns the other pads on the next scheduled step once the solo clears', () => {
        publish({ soloed: ['kit-pad-1'] });
        startSequencer(DEVICE, 120);
        expect(scheduledPads(DEVICE)).toEqual([1]);

        publish({});
        vi.mocked(scheduleToasterHit).mockClear();
        vi.mocked(getAudioTime).mockReturnValue(2);
        vi.advanceTimersByTime(2000);

        expect(scheduledPads(DEVICE)).toEqual([0, 1, 2]);
    });

    it("leaves a second kit's pads alone while this kit's are withheld", () => {
        publish({ soloed: ['kit-pad-0'], soloSafe: ['second-kit'] });

        startSequencer(DEVICE, 120);
        startSequencer(OTHER, 120);

        expect(scheduledPads(OTHER)).toEqual([0, 1, 2]);
        expect(scheduledPads(DEVICE)).toEqual([0]);
    });

    it("withholds a second kit's pads, pad 1 included, while this kit's pad 1 is soloed", () => {
        publish({ soloed: ['kit-pad-1'] });

        startSequencer(DEVICE, 120);
        startSequencer(OTHER, 120);

        expect(scheduledPads(DEVICE)).toEqual([1]);
        expect(scheduledPads(OTHER)).toEqual([]);
    });

    it('withholds a pad that has no track while a tracked pad of the same kit is soloed', () => {
        publish({ soloed: ['kit-pad-1'] });
        const kit = kitWithStep(activeStep());
        kit.patterns[0]!.tracks = [1, 3].map((padIndex) => ({ padIndex, steps: [activeStep()] }));
        toasterStore.set({ ...toasterStore.value, [DEVICE]: { ...defaultToasterState, kit } });

        startSequencer(DEVICE, 120);

        expect(scheduledPads(DEVICE)).toEqual([1]);
    });
});
