import { afterEach, describe, expect, it } from 'vitest';

import { defaultMidiStoreState, midiStore } from '#/modules/MIDI/stores';
import { getNotesForClip, projectMidiClipPlayback } from '#/modules/MIDI/useCases';

import { createTrack } from '../../../models/Track';
import { defaultTrackState, trackStore } from '../../../stores/trackStore';
import { planMidiSlip } from '../planMidiSlip';
import { slipClipContent } from '../slipClipContent';
import { trimClipStart } from '../trimClipStart';

import type { Clip } from '../../../stores/trackStore';

type MidiNote = ReturnType<typeof getNotesForClip>[number];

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

    it('refuses non-finite offsets, row shifts, forged anchors, and overflowing anchor shifts', () => {
        expect(planMidiSlip(loopedClip(), Number.NaN)).toBe('refused');
        expect(planMidiSlip(loopedClip(), 1, { rowLiftBeats: Number.POSITIVE_INFINITY })).toBe('refused');
        expect(planMidiSlip(loopedClip(), 1, { loopOriginBeat: 8 })).toBe('refused');
        expect(planMidiSlip(loopedClip(), 1, { loopOriginBeat: null })).toBe('refused');
        expect(
            planMidiSlip(loopedClip({ loopOriginBeat: -Number.MAX_VALUE, midiOffsetBeats: -Number.MAX_VALUE }), 3)
        ).toBe('refused');
    });

    it('treats current-offset slips on de-phased clips and float-noisy whole-loop slips as exact no-ops', () => {
        const dephased = loopedClip({ startBeat: 0, endBeat: 8, loopLength: 2, midiOffsetBeats: 3, loopOriginBeat: 0 });
        expect(planMidiSlip(dephased, 3)).toEqual({ clip: dephased, rowShiftBeats: 0 });

        const decimal = loopedClip({
            startBeat: 0,
            endBeat: 1.2,
            loopLength: 0.3,
            midiOffsetBeats: 0,
            loopOriginBeat: 0,
        });
        expect(planMidiSlip(decimal, 0.9)).toEqual({ clip: decimal, rowShiftBeats: 0 });
        expect(planMidiSlip(decimal, -0.9)).toEqual({ clip: decimal, rowShiftBeats: 0 });

        const decimalOffset = loopedClip({
            startBeat: 0,
            endBeat: 1.2,
            loopLength: 0.3,
            midiOffsetBeats: 0.2,
            loopOriginBeat: 0,
        });
        expect(planMidiSlip(decimalOffset, 0.8)).toEqual({ clip: decimalOffset, rowShiftBeats: 0 });

        const subTolerance = planMidiSlip(decimal, 0.3 - 1e-10);
        expect(subTolerance).not.toBe('refused');
        if (subTolerance === 'refused') {
            throw new Error('Expected valid sub-tolerance plan');
        }
        expect(subTolerance.clip.midiOffsetBeats).toBeCloseTo(0.3 - 1e-10, 12);
    });

    it('drops non-finite stored loopOriginBeat on fresh looped slips', () => {
        for (const badOrigin of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
            const plan = planMidiSlip(loopedClip({ loopOriginBeat: badOrigin }), 1);
            if (plan === 'refused') {
                throw new Error('Expected valid plan');
            }
            expect(plan.clip.midiOffsetBeats).toBe(1);
            expect(Object.hasOwn(plan.clip, 'loopOriginBeat')).toBe(false);
        }
        expect(planMidiSlip(loopedClip({ midiOffsetBeats: Number.NaN }), 1)).toBe('refused');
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

    it('handles triplet loop lengths with exact rotated pitches, beats, and whole-loop no-ops', () => {
        const cases = [
            {
                loopLength: 1 / 3,
                step: 1 / 9,
                notes: [
                    { id: 't-0', pitch: 60, startBeat: 0, duration: 0.05, velocity: 100 },
                    { id: 't-1', pitch: 61, startBeat: 1 / 9, duration: 0.05, velocity: 100 },
                    { id: 't-2', pitch: 62, startBeat: 2 / 9, duration: 0.05, velocity: 100 },
                ],
                expectedOrder: [62, 60, 61],
            },
            {
                loopLength: 1,
                step: 1 / 3,
                notes: [
                    { id: 't-0', pitch: 60, startBeat: 0, duration: 0.1, velocity: 100 },
                    { id: 't-1', pitch: 61, startBeat: 1 / 3, duration: 0.1, velocity: 100 },
                    { id: 't-2', pitch: 62, startBeat: 2 / 3, duration: 0.1, velocity: 100 },
                ],
                expectedOrder: [62, 60, 61],
            },
            {
                loopLength: 4 / 3,
                step: 4 / 9,
                notes: [
                    { id: 't-0', pitch: 60, startBeat: 0, duration: 0.1, velocity: 100 },
                    { id: 't-1', pitch: 61, startBeat: 4 / 9, duration: 0.1, velocity: 100 },
                    { id: 't-2', pitch: 62, startBeat: 8 / 9, duration: 0.1, velocity: 100 },
                ],
                expectedOrder: [62, 60, 61],
            },
        ];
        for (const { loopLength, step, notes, expectedOrder } of cases) {
            seed(loopedClip({ startBeat: 0, endBeat: loopLength * 2, loopLength, loopOriginBeat: 0 }), notes);
            expect(slipClipContent('c-loop', 'midi', -step)).toBe(true);
            const firstPass = playedPairs(readClip())
                .sort((a, b) => a.startBeat - b.startBeat)
                .slice(0, 3);
            expect(firstPass.map((n) => n.pitch)).toEqual(expectedOrder);
            expect(firstPass[0]!.startBeat).toBeCloseTo(0, 9);
            expect(firstPass[1]!.startBeat).toBeCloseTo(step, 9);
            expect(firstPass[2]!.startBeat).toBeCloseTo(step * 2, 9);

            // 12 slips of -loopLength/3 (4 full loops) returns to the exact starting offset and anchor.
            const startOffset = readClip().midiOffsetBeats ?? 0;
            const startOrigin = readClip().loopOriginBeat ?? 0;
            for (let index = 0; index < 12; index += 1) {
                const nextOffset = (readClip().midiOffsetBeats ?? 0) - loopLength / 3;
                expect(slipClipContent('c-loop', 'midi', nextOffset)).toBe(true);
            }
            const returned = readClip();
            expect(returned.midiOffsetBeats).toBeCloseTo(startOffset, 9);
            expect(returned.loopOriginBeat).toBeCloseTo(startOrigin, 9);
        }
    });

    it('keeps a de-phased clip regionStart, notes, and CC intact when slipped to -1', () => {
        seed(loopedClip({ startBeat: 0, endBeat: 4, loopLength: 2, midiOffsetBeats: 3, loopOriginBeat: 0 }), [
            { id: 'd-0', pitch: 60, startBeat: 3, duration: 0.25, velocity: 100 },
            { id: 'd-1', pitch: 62, startBeat: 4, duration: 0.25, velocity: 100 },
        ]);
        midiStore.set({
            ...midiStore.value!,
            ccByClipId: { 'c-loop': [{ id: 'cc-sustain', controller: 64, value: 127, beat: 3, channel: 0 }] },
        });

        expect(slipClipContent('c-loop', 'midi', -1)).toBe(true);
        const slipped = readClip();
        expect(slipped.midiOffsetBeats).toBe(1);
        expect(slipped.loopOriginBeat).toBe(2);
        const projected = projectMidiClipPlayback({
            notes: getNotesForClip('c-loop'),
            controlChanges: midiStore.value!.ccByClipId['c-loop']!,
            clip: slipped,
        });
        expect(
            projected.notes
                .map((n) => ({ pitch: n.pitch, startBeat: n.startBeat }))
                .sort((a, b) => a.startBeat - b.startBeat)
        ).toEqual([
            // -1 is congruent to 3 mod loopLength=2, so regionStart stays 3 and phase is preserved.
            { pitch: 60, startBeat: 0 },
            { pitch: 62, startBeat: 1 },
            { pitch: 60, startBeat: 2 },
            { pitch: 62, startBeat: 3 },
        ]);
        expect(projected.controlChanges.some((cc) => cc.controller === 64 && cc.value === 127)).toBe(true);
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

    it('keeps zero-duration notes rotating and negative out-of-loop notes silent', () => {
        seed(loopedClip(), [
            { id: 'neg', pitch: 55, startBeat: -0.5, duration: 0.25, velocity: 100 },
            { id: 'zero', pitch: 64, startBeat: 3, duration: 0, velocity: 100 },
        ]);

        expect(slipClipContent('c-loop', 'midi', -1)).toBe(true);

        const played = playedPairs(readClip()).sort((a, b) => a.startBeat - b.startBeat);
        expect(played.map(({ id, startBeat, duration }) => ({ id, startBeat, duration }))).toEqual([
            { id: 'zero', startBeat: 8, duration: 0 },
            { id: 'zero', startBeat: 12, duration: 0 },
        ]);
    });

    it('keeps exact rotated pitches and beats when an unanchored looped clip is slipped', () => {
        const clip = loopedClip();
        delete clip.loopOriginBeat;
        seed(clip, fourBeatNotes());

        expect(slipClipContent('c-loop', 'midi', -1)).toBe(true);
        let slipped = readClip();
        expect(Object.hasOwn(slipped, 'loopOriginBeat')).toBe(false);
        expect(
            playedPairs(slipped)
                .map(({ pitch, startBeat }) => ({ pitch, startBeat }))
                .sort((a, b) => a.startBeat - b.startBeat)
        ).toEqual([
            { pitch: 63, startBeat: 8 },
            { pitch: 60, startBeat: 9 },
            { pitch: 61, startBeat: 10 },
            { pitch: 62, startBeat: 11 },
            { pitch: 63, startBeat: 12 },
            { pitch: 60, startBeat: 13 },
            { pitch: 61, startBeat: 14 },
            { pitch: 62, startBeat: 15 },
        ]);

        expect(slipClipContent('c-loop', 'midi', 1)).toBe(true);
        slipped = readClip();
        expect(Object.hasOwn(slipped, 'loopOriginBeat')).toBe(false);
        expect(
            playedPairs(slipped)
                .map(({ pitch, startBeat }) => ({ pitch, startBeat }))
                .sort((a, b) => a.startBeat - b.startBeat)
        ).toEqual([
            { pitch: 61, startBeat: 8 },
            { pitch: 62, startBeat: 9 },
            { pitch: 63, startBeat: 10 },
            { pitch: 60, startBeat: 11 },
            { pitch: 61, startBeat: 12 },
            { pitch: 62, startBeat: 13 },
            { pitch: 63, startBeat: 14 },
            { pitch: 60, startBeat: 15 },
        ]);

        expect(slipClipContent('c-loop', 'midi', -4)).toBe(true);
        slipped = readClip();
        expect(Object.hasOwn(slipped, 'loopOriginBeat')).toBe(false);
        expect(
            playedPairs(slipped)
                .map(({ pitch, startBeat }) => ({ pitch, startBeat }))
                .sort((a, b) => a.startBeat - b.startBeat)
        ).toEqual([
            { pitch: 60, startBeat: 8 },
            { pitch: 61, startBeat: 9 },
            { pitch: 62, startBeat: 10 },
            { pitch: 63, startBeat: 11 },
            { pitch: 60, startBeat: 12 },
            { pitch: 61, startBeat: 13 },
            { pitch: 62, startBeat: 14 },
            { pitch: 63, startBeat: 15 },
        ]);
    });
});
