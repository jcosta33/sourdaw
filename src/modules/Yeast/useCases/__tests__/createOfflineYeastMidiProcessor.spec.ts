import { change, from, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';

import { defaultStep, withArpPatternParams } from '../../models/ArpPattern';
import { setActiveYeastDevice, yeastStore } from '../../stores/yeastStore';
import { captureOfflineYeastProjections } from '../captureOfflineYeastProjections';
import { createOfflineYeastMidiProcessor } from '../createOfflineYeastMidiProcessor';

const ppqOf = ({ samples, sampleRate }: { samples: number; sampleRate: number }) => samples / (sampleRate * 0.5);
const musicalPosition = () => ({
    bpm: 120,
    barIndex: 0,
    beatInBar: 0,
    timeSigNum: 4,
    timeSigDen: 4,
    loopEnabled: false,
    loopStartPpq: 0,
    loopEndPpq: 0,
});

// Offline rendering resolves each track's rack through the Yeast device that
// lives on that track (issue #2422), so a track only has a rack when the
// project holds its device — the seeds below give each test its track.
function seedYeastTrack(trackId: string, deviceId: string): void {
    const track = createTrack({ id: trackId, name: trackId, kind: 'midi' });
    track.devices.push({ id: deviceId, name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} });
    trackStore.set({ ...defaultTrackState, tracks: [track], selectedTrackId: trackId });
}

describe('createOfflineYeastMidiProcessor', () => {
    beforeEach(() => {
        seedYeastTrack('track-a', 'device-a');
        yeastStore.set({
            uiLevel: 1,
            processors: [
                {
                    id: 'transpose',
                    type: 'transposer',
                    name: 'Transposer',
                    bypassed: false,
                    params: { semitones: 12 },
                },
            ],
        });
    });

    afterEach(() => {
        // Restore a valid default so a null store never leaks across suites.
        yeastStore.set({ uiLevel: 1, processors: [] });
        setActiveYeastDevice(null);
        trackStore.set(defaultTrackState);
    });

    it('renders the short On Note phrase at its source frames in the offline route', () => {
        const process = createOfflineYeastMidiProcessor({
            resolvePpqPosition: ppqOf,
            resolveMusicalPosition: musicalPosition,
            projectionsByTrack: {
                'track-a': [
                    {
                        id: 'arp',
                        type: 'arpeggiator',
                        bypassed: false,
                        params: { gate: 0.52, swing: 0.07, rate_denom: 8 },
                    },
                ],
            },
        });
        const events = [];
        for (let i = 0; i < 16; i++) {
            const at = 24_300 + i * 6000;
            const note = [58, 61, 65, 70][i % 4];
            if (note === undefined) {
                throw new Error('missing fixture pitch');
            }
            events.push({
                timeSamples: at,
                timePpq: at / 24000,
                trackId: 'track-a',
                noteInstanceId: `source-${i}`,
                kind: { type: 'noteOn' as const, channel: 0, note, velocity: 100 },
            });
            events.push({
                timeSamples: at + 6000,
                timePpq: (at + 6000) / 24000,
                trackId: 'track-a',
                noteInstanceId: `source-${i}`,
                kind: { type: 'noteOff' as const, channel: 0, note },
            });
        }
        const output = process({
            trackId: 'track-a',
            sampleRate: 48_000,
            blockStartSamples: 24_000,
            blockEndSamples: 126_000,
            events,
        });
        const ons = output.filter((event) => event.kind.type === 'noteOn');
        const offs = output.filter((event) => event.kind.type === 'noteOff');
        expect(ons.map((event) => event.timeSamples)).toEqual(Array.from({ length: 16 }, (_, i) => 24_300 + i * 6000));
        expect(offs.map((event) => event.timeSamples)).toEqual(ons.map((event) => event.timeSamples + 6240));
        expect(offs.map((event) => event.noteInstanceId)).toEqual(ons.map((event) => event.noteInstanceId));
    });

    it('captures the track rack before the first processing call can observe a replacement', () => {
        const process = createOfflineYeastMidiProcessor({
            resolvePpqPosition: ppqOf,
            resolveMusicalPosition: musicalPosition,
        });
        yeastStore.set({ uiLevel: 1, processors: [] });
        const output = process({
            trackId: 'track-a',
            sampleRate: 48_000,
            blockStartSamples: 0,
            blockEndSamples: 128,
            events: [
                {
                    timeSamples: 0,
                    timePpq: 0,
                    trackId: 'track-a',
                    kind: { type: 'noteOn', channel: 0, note: 60, velocity: 100 },
                },
                {
                    timeSamples: 64,
                    timePpq: 64 / 24_000,
                    trackId: 'track-a',
                    kind: { type: 'noteOff', channel: 0, note: 60 },
                },
            ],
        });
        expect(output.map((event) => event.kind)).toEqual([
            { type: 'noteOn', channel: 0, note: 72, velocity: 100 },
            { type: 'noteOff', channel: 0, note: 72 },
        ]);
    });

    it('uses supplied per-track projections without borrowing live racks', () => {
        const projectionsByTrack = {
            'track-a': [{ id: 'down', type: 'transposer' as const, bypassed: false, params: { semitones: -12 } }],
        };
        const process = createOfflineYeastMidiProcessor({
            resolvePpqPosition: ppqOf,
            resolveMusicalPosition: musicalPosition,
            projectionsByTrack,
        });
        projectionsByTrack['track-a'][0]!.params.semitones = 7;
        const output = process({
            trackId: 'track-a',
            sampleRate: 48_000,
            blockStartSamples: 0,
            blockEndSamples: 128,
            events: [
                {
                    timeSamples: 0,
                    timePpq: 0,
                    trackId: 'track-a',
                    kind: { type: 'noteOn', channel: 0, note: 60, velocity: 100 },
                },
                {
                    timeSamples: 64,
                    timePpq: 64 / 24_000,
                    trackId: 'track-a',
                    kind: { type: 'noteOff', channel: 0, note: 60 },
                },
            ],
        });
        expect(output.map((event) => event.kind)).toEqual([
            { type: 'noteOn', channel: 0, note: 48, velocity: 100 },
            { type: 'noteOff', channel: 0, note: 48 },
        ]);
    });

    it('captures supplied track-device ownership and rack values without reading the live arrangement', () => {
        const processorsByDevice = {
            'alternate-device': [
                { id: 'down', type: 'transposer' as const, name: 'Down', bypassed: false, params: { semitones: -7 } },
            ],
        };
        const projectionsByTrack = captureOfflineYeastProjections({
            tracks: [{ id: 'track-a', devices: [{ id: 'alternate-device', type: 'yeast' }] }],
            processorsByDevice,
            grooveState: null,
        });
        processorsByDevice['alternate-device'][0]!.params.semitones = 3;
        expect(projectionsByTrack['track-a']).toEqual([
            { id: 'down', type: 'transposer', bypassed: false, params: { semitones: -7 } },
        ]);
        expect(yeastStore.value?.processors[0]?.params?.semitones).toBe(12);
    });

    it('does not acquire a newly appearing rack for a track absent from the captured input', () => {
        const process = createOfflineYeastMidiProcessor({
            resolvePpqPosition: ppqOf,
            resolveMusicalPosition: musicalPosition,
            projectionsByTrack: {},
        });
        const output = process({
            trackId: 'track-a',
            sampleRate: 48_000,
            blockStartSamples: 0,
            blockEndSamples: 128,
            events: [
                {
                    timeSamples: 0,
                    timePpq: 0,
                    trackId: 'track-a',
                    kind: { type: 'noteOn', channel: 0, note: 60, velocity: 100 },
                },
            ],
        });
        expect(output.map((event) => event.kind)).toEqual([{ type: 'noteOn', channel: 0, note: 60, velocity: 100 }]);
    });

    it('keeps the global processor override authoritative and detached for every track', () => {
        const processors = [
            { id: 'up', type: 'transposer' as const, name: 'Up', bypassed: false, params: { semitones: 5 } },
        ];
        const process = createOfflineYeastMidiProcessor({
            resolvePpqPosition: ppqOf,
            resolveMusicalPosition: musicalPosition,
            processors,
            projectionsByTrack: {},
        });
        processors[0]!.params.semitones = 9;
        const output = process({
            trackId: 'not-in-project',
            sampleRate: 48_000,
            blockStartSamples: 0,
            blockEndSamples: 128,
            events: [
                {
                    timeSamples: 0,
                    timePpq: 0,
                    trackId: 'not-in-project',
                    kind: { type: 'noteOn', channel: 0, note: 60, velocity: 100 },
                },
                {
                    timeSamples: 64,
                    timePpq: 64 / 24_000,
                    trackId: 'not-in-project',
                    kind: { type: 'noteOff', channel: 0, note: 60 },
                },
            ],
        });
        expect(output.map((event) => event.kind)).toEqual([
            { type: 'noteOn', channel: 0, note: 65, velocity: 100 },
            { type: 'noteOff', channel: 0, note: 65 },
        ]);
    });

    it('resolves a track rack once per render and stays deterministic after live state changes', () => {
        const processSnapshot = createOfflineYeastMidiProcessor({
            resolvePpqPosition: ppqOf,
            resolveMusicalPosition: musicalPosition,
        });
        const events = [
            {
                timeSamples: 24_000,
                timePpq: 1,
                trackId: 'track-a',
                kind: { type: 'noteOn' as const, channel: 0, note: 60, velocity: 100 },
            },
            {
                timeSamples: 48_000,
                timePpq: 2,
                trackId: 'track-a',
                kind: { type: 'noteOff' as const, channel: 0, note: 60 },
            },
        ];

        const first = processSnapshot({
            trackId: 'track-a',
            sampleRate: 48_000,
            blockStartSamples: 0,
            blockEndSamples: 96_000,
            events: structuredClone(events),
        });
        yeastStore.set({ uiLevel: 1, processors: [] });
        const second = processSnapshot({
            trackId: 'track-a',
            sampleRate: 48_000,
            blockStartSamples: 0,
            blockEndSamples: 96_000,
            events: structuredClone(events),
        });

        expect(first.map((event) => event.kind)).toEqual([
            { type: 'noteOn', channel: 0, note: 72, velocity: 100 },
            { type: 'noteOff', channel: 0, note: 72 },
        ]);
        expect(second).toEqual(first);
    });

    it('drives transport generators through chronological playing blocks', () => {
        seedYeastTrack('track-generator', 'device-generator');
        yeastStore.set({
            uiLevel: 1,
            processors: [
                {
                    id: 'euclid',
                    type: 'euclidean',
                    name: 'Euclidean',
                    bypassed: false,
                    params: { hits: 1, steps: 1, rate_denom: 16, note: 64 },
                },
            ],
        });
        const visitedPpq: number[] = [];
        const processSnapshot = createOfflineYeastMidiProcessor({
            resolvePpqPosition: ppqOf,
            resolveMusicalPosition: (ppqPosition) => {
                visitedPpq.push(ppqPosition);
                return { ...musicalPosition(), beatInBar: ppqPosition };
            },
        });

        const output = processSnapshot({
            trackId: 'track-generator',
            sampleRate: 48_000,
            blockStartSamples: 0,
            blockEndSamples: 7_000,
            events: [],
        });

        expect(output.some((event) => event.kind.type === 'noteOn')).toBe(true);
        expect(output.every((event) => Number.isFinite(event.timePpq))).toBe(true);
        expect(visitedPpq.length).toBeGreaterThan(1);
        expect(visitedPpq[1]).toBeGreaterThan(visitedPpq[0]!);
    });

    it('releases a voice at the render boundary when its source note-off lies beyond it', () => {
        // Seed first, THEN author the rack: the device-switch projection a
        // re-seed triggers replaces any still-unflushed un-pinned rack value,
        // so the rack must be written while the test's own device is active.
        seedYeastTrack('track-tail', 'device-tail');
        yeastStore.set({
            uiLevel: 1,
            processors: [
                {
                    id: 'transpose',
                    type: 'transposer',
                    name: 'Transposer',
                    bypassed: false,
                    params: { semitones: 12 },
                },
            ],
        });
        const processSnapshot = createOfflineYeastMidiProcessor({
            resolvePpqPosition: ({ samples }) => samples / 100,
            resolveMusicalPosition: musicalPosition,
        });

        const output = processSnapshot({
            trackId: 'track-tail',
            sampleRate: 48_000,
            blockStartSamples: 0,
            blockEndSamples: 200,
            events: [
                {
                    timeSamples: 100,
                    timePpq: 1,
                    trackId: 'track-tail',
                    kind: { type: 'noteOn', channel: 0, note: 60, velocity: 100 },
                },
                {
                    timeSamples: 500,
                    timePpq: 5,
                    trackId: 'track-tail',
                    kind: { type: 'noteOff', channel: 0, note: 60 },
                },
            ],
        });

        expect(output.map((event) => ({ timeSamples: event.timeSamples, kind: event.kind }))).toEqual([
            { timeSamples: 100, kind: { type: 'noteOn', channel: 0, note: 72, velocity: 100 } },
            { timeSamples: 200, kind: { type: 'noteOff', channel: 0, note: 72 } },
        ]);
    });

    it('preserves source routes while delayed processor output crosses offline blocks', () => {
        const processSnapshot = createOfflineYeastMidiProcessor({
            resolvePpqPosition: ppqOf,
            resolveMusicalPosition: musicalPosition,
            processors: [
                {
                    id: 'repeat',
                    type: 'repeater',
                    name: 'Repeater',
                    bypassed: false,
                    params: { repeat_count: 1, rate_denom: 16 },
                },
            ],
        });

        const output = processSnapshot({
            trackId: 'track-a',
            sampleRate: 48_000,
            blockStartSamples: 0,
            blockEndSamples: 7_000,
            events: [
                {
                    timeSamples: 0,
                    timePpq: 0,
                    trackId: 'clip-route-a',
                    kind: { type: 'noteOn', channel: 0, note: 60, velocity: 100 },
                },
                {
                    timeSamples: 100,
                    timePpq: 100 / 24_000,
                    trackId: 'clip-route-a',
                    kind: { type: 'noteOff', channel: 0, note: 60 },
                },
            ],
        });
        const routedNotes = output.filter((event) => event.kind.type === 'noteOn' || event.kind.type === 'noteOff');

        expect(routedNotes.some((event) => event.timeSamples > 128)).toBe(true);
        expect(routedNotes.every((event) => event.trackId === 'clip-route-a')).toBe(true);
    });

    it('builds an empty rack from an unhydrated (null) store and passes events through unchanged', () => {
        // No explicit processors + a null store must still produce a valid
        // offline processor over an empty rack, rather than throw.
        yeastStore.set(null);
        const processSnapshot = createOfflineYeastMidiProcessor({
            resolvePpqPosition: ppqOf,
            resolveMusicalPosition: musicalPosition,
        });

        const output = processSnapshot({
            trackId: 'track-a',
            sampleRate: 48_000,
            blockStartSamples: 0,
            blockEndSamples: 96_000,
            events: [
                {
                    timeSamples: 0,
                    timePpq: 0,
                    trackId: 'track-a',
                    kind: { type: 'noteOn', channel: 0, note: 60, velocity: 100 },
                },
            ],
        });

        expect(output.map((event) => event.kind)).toEqual([{ type: 'noteOn', channel: 0, note: 60, velocity: 100 }]);
    });

    it('renders each track through its own device rack, not the active one', () => {
        // Two Yeast devices, two racks (issue #2422): an offline render spans
        // every track, so each track's notes must run through the rack of the
        // device on THAT track. Reverted to a single active-rack snapshot,
        // both tracks would go through one rack and one pitch would be wrong.
        let document = from({}) as Doc<{ yeast?: unknown }>;
        configureAutomergeStoragePort({
            getDoc: () => document,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                document = change(document, (draft) => changeFn(draft as unknown as Record<string, unknown>));
            },
        });
        try {
            const firstTrack = createTrack({ id: 'track-a', name: 'track-a', kind: 'midi' });
            firstTrack.devices.push({
                id: 'device-a',
                name: 'Yeast',
                type: 'yeast',
                bypassed: false,
                parameterValues: {},
            });
            const secondTrack = createTrack({ id: 'track-b', name: 'track-b', kind: 'midi' });
            secondTrack.devices.push({
                id: 'device-b',
                name: 'Yeast',
                type: 'yeast',
                bypassed: false,
                parameterValues: {},
            });
            trackStore.set({
                ...defaultTrackState,
                tracks: [firstTrack, secondTrack],
                selectedTrackId: 'track-a',
            });

            const transpose = (id: string, semitones: number) => ({
                id,
                type: 'transposer' as const,
                name: 'Transposer',
                bypassed: false,
                params: { semitones },
            });
            setActiveYeastDevice('device-a');
            yeastStore.set({ uiLevel: 1, processors: [transpose('up', 12)] });
            setActiveYeastDevice('device-b');
            yeastStore.set({ uiLevel: 1, processors: [transpose('down', -12)] });
            flushAutomergeStorageWrites();

            const processSnapshot = createOfflineYeastMidiProcessor({
                resolvePpqPosition: ppqOf,
                resolveMusicalPosition: musicalPosition,
            });
            const notePair = (trackId: string) => [
                {
                    timeSamples: 0,
                    timePpq: 0,
                    trackId,
                    kind: { type: 'noteOn' as const, channel: 0, note: 60, velocity: 100 },
                },
                {
                    timeSamples: 24_000,
                    timePpq: 1,
                    trackId,
                    kind: { type: 'noteOff' as const, channel: 0, note: 60 },
                },
            ];
            const renderTrack = (trackId: string): number[] =>
                processSnapshot({
                    trackId,
                    sampleRate: 48_000,
                    blockStartSamples: 0,
                    blockEndSamples: 48_000,
                    events: notePair(trackId),
                }).flatMap((event) => (event.kind.type === 'noteOn' ? [event.kind.note] : []));

            // device-a racks +12, device-b racks -12; the active device at
            // render time is device-b (last pinned), so a shared active-rack
            // snapshot would transpose BOTH tracks down.
            expect(renderTrack('track-a')).toEqual([72]);
            expect(renderTrack('track-b')).toEqual([48]);
        } finally {
            flushAutomergeStorageWrites();
            configureAutomergeStoragePort(null);
        }
    });

    describe('held-chord arpeggiator downbeat alignment (#8868)', () => {
        const SAMPLE_RATE = 44_100;
        const BPM = 126;
        const SAMPLES_PER_BEAT = 21_000;
        const CHORD_DURATION_SAMPLES = SAMPLES_PER_BEAT * 3;
        const LOOP_LENGTH_SAMPLES = SAMPLES_PER_BEAT * 16;
        const CHORD_UNSORTED = [64, 57, 50, 60, 53] as const;
        const CHORD_ASCENDING = [50, 53, 57, 60, 64] as const;

        const ppqAt126 = ({ samples, sampleRate }: { samples: number; sampleRate: number }) =>
            samples / ((sampleRate * 60) / BPM);
        const musicalAt126 = (ppqPosition: number) => ({
            bpm: BPM,
            barIndex: Math.floor(ppqPosition / 4),
            beatInBar: ppqPosition % 4,
            timeSigNum: 4,
            timeSigDen: 4,
            loopEnabled: false,
            loopStartPpq: 0,
            loopEndPpq: 0,
        });

        function isNoteOn<Event extends { kind: { type: string } }>(
            event: Event
        ): event is Event & { kind: Extract<Event['kind'], { type: 'noteOn' }> } {
            return event.kind.type === 'noteOn';
        }

        function chordInputEvents() {
            return CHORD_UNSORTED.flatMap((note, index) => [
                {
                    timeSamples: 0,
                    timePpq: 0,
                    trackId: 'track-a',
                    noteInstanceId: `source-${index}`,
                    kind: { type: 'noteOn' as const, channel: 0, note, velocity: 100 },
                },
                {
                    timeSamples: CHORD_DURATION_SAMPLES,
                    timePpq: 3,
                    trackId: 'track-a',
                    noteInstanceId: `source-${index}`,
                    kind: { type: 'noteOff' as const, channel: 0, note },
                },
            ]);
        }

        it('pins Up 1/8 downbeat to sample 0 with no duplicate chord attacks', () => {
            const process = createOfflineYeastMidiProcessor({
                resolvePpqPosition: ppqAt126,
                resolveMusicalPosition: musicalAt126,
                projectionsByTrack: {
                    'track-a': [
                        {
                            id: 'arp-up',
                            type: 'arpeggiator',
                            bypassed: false,
                            params: { mode: 0, rate_denom: 8, rate_type: 0, gate: 0.8, swing: 0, restart_mode: 1 },
                        },
                    ],
                },
            });

            const output = process({
                trackId: 'track-a',
                sampleRate: SAMPLE_RATE,
                blockStartSamples: 0,
                blockEndSamples: LOOP_LENGTH_SAMPLES,
                events: chordInputEvents(),
            });
            const ons = output.filter(isNoteOn);

            expect(ons.filter((event) => event.timeSamples === 0)).toHaveLength(1);
            expect(ons.map((event) => event.timeSamples)).toEqual([0, 10_500, 21_000, 31_500, 42_000, 52_500]);
            expect(ons.map((event) => event.kind.note)).toEqual([...CHORD_ASCENDING, 50]);
        });

        it('pins Pattern 1/16 downbeat to sample 0 with no duplicate chord attacks', () => {
            const process = createOfflineYeastMidiProcessor({
                resolvePpqPosition: ppqAt126,
                resolveMusicalPosition: musicalAt126,
                projectionsByTrack: {
                    'track-a': [
                        {
                            id: 'arp-pattern',
                            type: 'arpeggiator',
                            bypassed: false,
                            params: withArpPatternParams(
                                { mode: 7, rate_denom: 16, rate_type: 0, gate: 0.8, swing: 0, restart_mode: 1 },
                                [{ ...defaultStep(), active: true }]
                            ),
                        },
                    ],
                },
            });

            const output = process({
                trackId: 'track-a',
                sampleRate: SAMPLE_RATE,
                blockStartSamples: 0,
                blockEndSamples: LOOP_LENGTH_SAMPLES,
                events: chordInputEvents(),
            });
            const ons = output.filter(isNoteOn);

            expect(ons.filter((event) => event.timeSamples === 0)).toHaveLength(1);
            expect(ons.map((event) => event.timeSamples)).toEqual(Array.from({ length: 12 }, (_, i) => i * 5_250));
            expect(ons.map((event) => event.kind.note)).toEqual(
                Array.from({ length: 12 }, (_, i) => CHORD_ASCENDING[i % CHORD_ASCENDING.length])
            );
        });

        it('offsets Pattern 1/16 downbeat by only the downstream Humanizer mean (30 ms)', () => {
            const process = createOfflineYeastMidiProcessor({
                resolvePpqPosition: ppqAt126,
                resolveMusicalPosition: musicalAt126,
                projectionsByTrack: {
                    'track-a': [
                        {
                            id: 'arp-pattern',
                            type: 'arpeggiator',
                            bypassed: false,
                            params: withArpPatternParams(
                                { mode: 7, rate_denom: 16, rate_type: 0, gate: 0.8, swing: 0, restart_mode: 1 },
                                [{ ...defaultStep(), active: true }]
                            ),
                        },
                        {
                            id: 'humanizer',
                            type: 'humanizer',
                            bypassed: false,
                            params: { timing_mean_ms: 30, timing_sigma_ms: 0, vel_sigma: 0 },
                        },
                    ],
                },
            });

            const output = process({
                trackId: 'track-a',
                sampleRate: SAMPLE_RATE,
                blockStartSamples: 0,
                blockEndSamples: LOOP_LENGTH_SAMPLES,
                events: chordInputEvents(),
            });
            const ons = output.filter(isNoteOn);

            expect(ons[0]?.timeSamples).toBe(1_323);
            expect(ons[0]?.kind.note).toBe(50);
            expect(ons[1]?.timeSamples).toBe(6_573);
            expect(ons[1]?.kind.note).toBe(53);
        });
    });
});
