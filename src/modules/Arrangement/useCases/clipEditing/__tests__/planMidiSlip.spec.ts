import { afterEach, describe, expect, it } from 'vitest';

import { type Clip, defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { type MidiNote } from '#/modules/MIDI/models/MidiNote';
import { defaultMidiStoreState, midiStore } from '#/modules/MIDI/stores';
import { getNotesForClip, projectMidiClipPlayback } from '#/modules/MIDI/useCases';

import { createTrack } from '../../../models/Track';
import { planMidiSlip } from '../planMidiSlip';
import { slipClipContent } from '../slipClipContent';
import { trimClipStart } from '../trimClipStart';

function loopedClip(overrides: Partial<Clip> = {}): Clip {
    return {
        id: 'c-loop',
        trackId: 't-keys',
        name: 'Loop',
        startBeat: 8,
        endBeat: 16,
        type: 'midi',
        audioOffsetBeats: 0,
        midiOffsetBeats: 0,
        loopEnabled: true,
        loopLength: 4,
        loopOriginBeat: 8,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '',
        locked: false,
        muted: false,
        ...overrides,
    };
}

function seed(clip: Clip, notes: MidiNote[]): void {
    const track = createTrack({ id: 't-keys', name: 'Keys', kind: 'midi', withoutDefaultDevice: true });
    trackStore.set({ ...defaultTrackState, tracks: [{ ...track, clips: [clip] }] });
    midiStore.set({
        ...defaultMidiStoreState,
        notesByClipId: { [clip.id]: notes },
    });
}

function fourBeatNotes(extra: MidiNote[] = []): MidiNote[] {
    return [
        ...[0, 1, 2, 3].map((startBeat, index) => ({
            id: `n-${index}`,
            pitch: 60 + index,
            startBeat,
            duration: 0.25,
            velocity: 100,
        })),
        ...extra,
    ];
}

function readClip(clipId = 'c-loop'): Clip {
    return trackStore.value!.tracks[0]!.clips.find((c) => c.id === clipId)!;
}

function playedPairs(clip: Clip) {
    return projectMidiClipPlayback({
        notes: getNotesForClip(clip.id),
        controlChanges: [],
        clip,
    }).notes.map((n) => ({ id: n.id, pitch: n.pitch, startBeat: n.startBeat, duration: n.duration }));
}

describe('planMidiSlip', () => {
    it('rotates an anchored looped clip by shifting loopOriginBeat inversely with zero row shift', () => {
        const clip = loopedClip();
        expect(planMidiSlip(clip, -1)).toEqual({
            clip: { ...clip, midiOffsetBeats: 3, loopOriginBeat: 5 },
            rowShiftBeats: 0,
        });
        expect(planMidiSlip(clip, 1)).toEqual({
            clip: { ...clip, midiOffsetBeats: 1, loopOriginBeat: 7 },
            rowShiftBeats: 0,
        });
    });

    it('treats whole-loop slips as exact zero-drift no-ops', () => {
        const clip = loopedClip();
        for (const offset of [-4, 4, -8, 8, 0]) {
            const plan = planMidiSlip(clip, offset);
            expect(plan).toEqual({ clip, rowShiftBeats: 0 });
            if (plan === 'refused') {
                throw new Error('Expected a valid plan');
            }
            expect(Object.is(plan.clip.midiOffsetBeats, 0)).toBe(true);
        }
    });

    it('keeps regionStart fixed on a de-phased clip', () => {
        const clip = loopedClip({ startBeat: 0, endBeat: 8, loopLength: 2, midiOffsetBeats: 3, loopOriginBeat: 0 });
        const plan = planMidiSlip(clip, -1);
        expect(plan).toEqual({
            clip: { ...clip, midiOffsetBeats: 1, loopOriginBeat: 2 },
            rowShiftBeats: 0,
        });
    });

    it('keeps unanchored clips unanchored on slip', () => {
        const clip = loopedClip();
        delete clip.loopOriginBeat;
        const plan = planMidiSlip(clip, -1);
        expect(plan).toEqual({
            clip: { ...clip, midiOffsetBeats: 3 },
            rowShiftBeats: 0,
        });
        expect(plan !== 'refused' && Object.hasOwn(plan.clip, 'loopOriginBeat')).toBe(false);
    });

    it('restores recorded inverses verbatim with optional anchor tri-state', () => {
        const clip = loopedClip({ midiOffsetBeats: 1, loopOriginBeat: 7 });
        expect(planMidiSlip(clip, 3, { rowLiftBeats: -4 })).toEqual({
            clip: { ...clip, midiOffsetBeats: 3, loopOriginBeat: 7 },
            rowShiftBeats: -4,
        });
        expect(planMidiSlip(clip, 0, { rowLiftBeats: 0, loopOriginBeat: 8 })).toEqual({
            clip: { ...clip, midiOffsetBeats: 0, loopOriginBeat: 8 },
            rowShiftBeats: 0,
        });
        const cleared = planMidiSlip(clip, 0, { rowLiftBeats: 0, loopOriginBeat: null });
        expect(cleared).not.toBe('refused');
        expect(cleared !== 'refused' && Object.hasOwn(cleared.clip, 'loopOriginBeat')).toBe(false);
    });

    it('refuses non-finite offsets, row shifts, and overflowing anchor shifts', () => {
        expect(planMidiSlip(loopedClip(), Number.NaN)).toBe('refused');
        expect(planMidiSlip(loopedClip(), 1, { rowLiftBeats: Number.POSITIVE_INFINITY })).toBe('refused');
        expect(
            planMidiSlip(loopedClip({ loopOriginBeat: -Number.MAX_VALUE, midiOffsetBeats: -Number.MAX_VALUE }), 3)
        ).toBe('refused');
    });
});

describe('slipClipContent playback rotation (#9136)', () => {
    afterEach(() => {
        trackStore.set(structuredClone(defaultTrackState));
        midiStore.set(structuredClone(defaultMidiStoreState));
    });

    it.each([
        {
            label: '-1',
            offset: -1,
            expected: [
                { pitch: 63, startBeat: 8 },
                { pitch: 60, startBeat: 9 },
                { pitch: 61, startBeat: 10 },
                { pitch: 62, startBeat: 11 },
                { pitch: 63, startBeat: 12 },
                { pitch: 60, startBeat: 13 },
                { pitch: 61, startBeat: 14 },
                { pitch: 62, startBeat: 15 },
            ],
        },
        {
            label: '+1',
            offset: 1,
            expected: [
                { pitch: 61, startBeat: 8 },
                { pitch: 62, startBeat: 9 },
                { pitch: 63, startBeat: 10 },
                { pitch: 60, startBeat: 11 },
                { pitch: 61, startBeat: 12 },
                { pitch: 62, startBeat: 13 },
                { pitch: 63, startBeat: 14 },
                { pitch: 60, startBeat: 15 },
            ],
        },
        {
            label: '-5 (matches -1)',
            offset: -5,
            expected: [
                { pitch: 63, startBeat: 8 },
                { pitch: 60, startBeat: 9 },
                { pitch: 61, startBeat: 10 },
                { pitch: 62, startBeat: 11 },
                { pitch: 63, startBeat: 12 },
                { pitch: 60, startBeat: 13 },
                { pitch: 61, startBeat: 14 },
                { pitch: 62, startBeat: 15 },
            ],
        },
        {
            label: '+5 (matches +1)',
            offset: 5,
            expected: [
                { pitch: 61, startBeat: 8 },
                { pitch: 62, startBeat: 9 },
                { pitch: 63, startBeat: 10 },
                { pitch: 60, startBeat: 11 },
                { pitch: 61, startBeat: 12 },
                { pitch: 62, startBeat: 13 },
                { pitch: 63, startBeat: 14 },
                { pitch: 60, startBeat: 15 },
            ],
        },
        {
            label: '-9 (matches -1)',
            offset: -9,
            expected: [
                { pitch: 63, startBeat: 8 },
                { pitch: 60, startBeat: 9 },
                { pitch: 61, startBeat: 10 },
                { pitch: 62, startBeat: 11 },
                { pitch: 63, startBeat: 12 },
                { pitch: 60, startBeat: 13 },
                { pitch: 61, startBeat: 14 },
                { pitch: 62, startBeat: 15 },
            ],
        },
        {
            label: '+9 (matches +1)',
            offset: 9,
            expected: [
                { pitch: 61, startBeat: 8 },
                { pitch: 62, startBeat: 9 },
                { pitch: 63, startBeat: 10 },
                { pitch: 60, startBeat: 11 },
                { pitch: 61, startBeat: 12 },
                { pitch: 62, startBeat: 13 },
                { pitch: 63, startBeat: 14 },
                { pitch: 60, startBeat: 15 },
            ],
        },
    ])(
        'rotates notes through the loop cleanly for slip $label and keeps out-of-loop notes silent',
        ({ offset, expected }) => {
            seed(
                loopedClip(),
                fourBeatNotes([{ id: 'outside', pitch: 72, startBeat: 4.5, duration: 0.25, velocity: 100 }])
            );

            expect(slipClipContent('c-loop', 'midi', offset)).toBe(true);

            const slipped = readClip();
            const played = playedPairs(slipped).sort((a, b) => a.startBeat - b.startBeat);
            expect(played.map(({ pitch, startBeat }) => ({ pitch, startBeat }))).toEqual(expected);
            expect(played.some((n) => n.id === 'outside')).toBe(false);
            expect(getNotesForClip('c-loop').map((n) => n.startBeat)).toEqual([0, 1, 2, 3, 4.5]);
        }
    );

    it('rotates cleanly after both sub-loop and deep multi-loop start trims and round-trips', () => {
        for (const trimTarget of [10, 13]) {
            seed(
                loopedClip({ endBeat: 20 }),
                fourBeatNotes([{ id: 'outside', pitch: 72, startBeat: 4.5, duration: 0.25, velocity: 100 }])
            );
            expect(trimClipStart('c-loop', trimTarget)).toBe(true);
            const afterTrim = readClip();
            const originAfterTrim = afterTrim.loopOriginBeat!;
            const offsetAfterTrim = afterTrim.midiOffsetBeats ?? 0;

            expect(slipClipContent('c-loop', 'midi', offsetAfterTrim + 1)).toBe(true);
            const afterSlip = readClip();
            const played = playedPairs(afterSlip);
            expect(played.some((n) => n.id === 'outside')).toBe(false);
            for (const pitch of [60, 61, 62, 63]) {
                expect(played.some((n) => n.pitch === pitch)).toBe(true);
            }

            expect(slipClipContent('c-loop', 'midi', offsetAfterTrim)).toBe(true);
            const roundTripped = readClip();
            expect(roundTripped.midiOffsetBeats).toBe(offsetAfterTrim);
            expect(roundTripped.loopOriginBeat).toBe(originAfterTrim);
            expect(playedPairs(roundTripped)).toEqual(playedPairs(afterTrim));
        }
    });

    it('handles triplet loop lengths across repeated slips', () => {
        for (const loopLength of [1 / 3, 1, 4 / 3]) {
            seed(
                loopedClip({ startBeat: 0, endBeat: loopLength * 4, loopLength, loopOriginBeat: 0 }),
                [0, 1 / 3, 2 / 3].map((startBeat, index) => ({
                    id: `t-${index}`,
                    pitch: 60 + index,
                    startBeat,
                    duration: 0.1,
                    velocity: 100,
                }))
            );
            expect(slipClipContent('c-loop', 'midi', -loopLength / 3)).toBe(true);
            expect(slipClipContent('c-loop', 'midi', (-2 * loopLength) / 3)).toBe(true);
            const after = readClip();
            const played = playedPairs(after);
            expect(played.length).toBeGreaterThan(0);
            expect(Number.isFinite(after.midiOffsetBeats)).toBe(true);
            expect(Number.isFinite(after.loopOriginBeat)).toBe(true);
        }
    });

    it('keeps a sustained note crossing the loop seam intact in storage and seamless in playback', () => {
        seed(loopedClip(), [{ id: 'sustain', pitch: 60, startBeat: 3.5, duration: 1, velocity: 100 }]);

        expect(slipClipContent('c-loop', 'midi', -1)).toBe(true);

        const stored = getNotesForClip('c-loop');
        expect(stored).toHaveLength(1);
        expect(stored[0]).toMatchObject({ id: 'sustain', startBeat: 3.5, duration: 1 });
        const played = playedPairs(readClip()).sort((a, b) => a.startBeat - b.startBeat);
        expect(played.map(({ startBeat, duration }) => ({ startBeat, duration }))).toEqual([
            { startBeat: 8.5, duration: 0.5 },
            { startBeat: 9, duration: 0.5 },
            { startBeat: 12.5, duration: 0.5 },
            { startBeat: 13, duration: 0.5 },
        ]);
    });

    it('keeps all notes audible when an unanchored looped clip is slipped', () => {
        const clip = loopedClip();
        delete clip.loopOriginBeat;
        seed(clip, fourBeatNotes());
        for (const offset of [-1, 1, -4]) {
            expect(slipClipContent('c-loop', 'midi', offset)).toBe(true);
            const slipped = readClip();
            expect(Object.hasOwn(slipped, 'loopOriginBeat')).toBe(false);
            expect(playedPairs(slipped)).toHaveLength(8);
        }
    });
});
