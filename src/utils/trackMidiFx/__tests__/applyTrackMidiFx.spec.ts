import { describe, expect, it } from 'vitest';

import { applyTrackMidiFx as applyWithSelector } from '../applyTrackMidiFx';
import { hashSeed } from '../hashSeed';
import {
    type TrackMidiFxDevice,
    type TrackMidiFxPass,
    type TrackMidiFxProbabilitySelector,
} from '../trackMidiFxDevice';

type MidiNote = { id: string; pitch: number; startBeat: number; duration: number; velocity: number };

const PASS: TrackMidiFxPass = { projectProbabilitySeed: 7, clipId: 'clip-1', absoluteOccurrenceIndex: 0 };

/** A stand-in roll that depends on every key the real one reads. */
const selectProbability: TrackMidiFxProbabilitySelector = (input) =>
    hashSeed(`${input.projectProbabilitySeed}:${input.clipId}:${input.eventId}:${input.absoluteOccurrenceIndex}`) %
        100 <
    input.probabilityPercent;

function applyTrackMidiFx(input: {
    midiFx: readonly TrackMidiFxDevice[];
    notes: readonly MidiNote[];
    pass: TrackMidiFxPass;
}): readonly MidiNote[] {
    return applyWithSelector({ ...input, selectProbability });
}

function note(id: string, pitch: number, startBeat: number, duration: number, velocity = 100): MidiNote {
    return { id, pitch, startBeat, duration, velocity };
}

function device(
    type: TrackMidiFxDevice['type'],
    parameterValues: Record<string, number>,
    overrides: Partial<TrackMidiFxDevice> = {}
): TrackMidiFxDevice {
    return { id: `fx-${type}`, type, bypassed: false, parameterValues, ...overrides };
}

const CHORD = [note('c', 60, 0, 1), note('e', 64, 0, 1), note('g', 67, 0, 1)];

function summarize(notes: readonly MidiNote[]) {
    return notes.map((entry) => [entry.pitch, entry.startBeat, entry.duration, entry.velocity]);
}

describe('applyTrackMidiFx arpeggiator', () => {
    it.each([
        [0, [60, 64, 67, 60]],
        [1, [67, 64, 60, 67]],
        [2, [60, 64, 67, 64]],
    ])('plays a held chord in mode %i, one note per rate step', (mode, pitches) => {
        const result = applyTrackMidiFx({
            midiFx: [device('arp', { rate: 0.25, mode })],
            notes: CHORD,
            pass: PASS,
        });
        expect(summarize(result)).toEqual(pitches.map((pitch, index) => [pitch, index * 0.25, 0.25, 100]));
    });

    it('cuts the last step at the chord end', () => {
        const result = applyTrackMidiFx({
            midiFx: [device('arp', { rate: 0.5, mode: 0 })],
            notes: [note('c', 60, 2, 1.25), note('e', 64, 2, 1.25)],
            pass: PASS,
        });
        expect(summarize(result)).toEqual([
            [60, 2, 0.5, 100],
            [64, 2.5, 0.5, 100],
            [60, 3, 0.25, 100],
        ]);
    });

    it('draws the random mode from the pass, the same way every time', () => {
        const midiFx = [device('arp', { rate: 0.125, mode: 3 })];
        const first = applyTrackMidiFx({ midiFx, notes: CHORD, pass: PASS });
        const again = applyTrackMidiFx({ midiFx, notes: CHORD, pass: PASS });
        expect(summarize(again)).toEqual(summarize(first));
        expect(first).toHaveLength(8);
        expect(first.every((step) => [60, 64, 67].includes(step.pitch))).toBe(true);
    });

    it('draws a different order on the next pass of a loop', () => {
        const midiFx = [device('arp', { rate: 0.125, mode: 3 })];
        const first = applyTrackMidiFx({ midiFx, notes: CHORD, pass: PASS });
        const next = applyTrackMidiFx({ midiFx, notes: CHORD, pass: { ...PASS, absoluteOccurrenceIndex: 1 } });
        expect(next.map((step) => step.pitch)).not.toEqual(first.map((step) => step.pitch));
    });

    it('arpeggiates each chord on its own start', () => {
        const result = applyTrackMidiFx({
            midiFx: [device('arp', { rate: 0.5, mode: 0 })],
            notes: [note('a', 60, 0, 1), note('b', 72, 2, 0.5)],
            pass: PASS,
        });
        expect(summarize(result)).toEqual([
            [60, 0, 0.5, 100],
            [60, 0.5, 0.5, 100],
            [72, 2, 0.5, 100],
        ]);
    });
});

describe('applyTrackMidiFx velocity', () => {
    it.each([
        [{ scale: 0.5, offset: 10 }, 100, 60],
        [{ scale: 2, offset: 0 }, 100, 127],
        [{ scale: 1, offset: -64 }, 100, 36],
        [{ scale: 1, offset: -64 }, 20, 1],
    ])('maps %j on velocity %i to %i', (parameterValues, velocity, expected) => {
        const result = applyTrackMidiFx({
            midiFx: [device('velocity', parameterValues)],
            notes: [note('a', 60, 0, 1, velocity)],
            pass: PASS,
        });
        expect(result.map((entry) => entry.velocity)).toEqual([expected]);
    });
});

describe('applyTrackMidiFx probability', () => {
    const many = Array.from({ length: 200 }, (_, index) => note(`n${index}`, 60, index, 0.5));

    it('keeps every note at 100 percent and none at 0', () => {
        expect(
            applyTrackMidiFx({ midiFx: [device('probability', { chance: 100 })], notes: many, pass: PASS })
        ).toHaveLength(200);
        expect(
            applyTrackMidiFx({ midiFx: [device('probability', { chance: 0 })], notes: many, pass: PASS })
        ).toHaveLength(0);
    });

    it('drops the same notes every time and rolls afresh on the next pass', () => {
        const midiFx = [device('probability', { chance: 50, seed: 99 })];
        const first = applyTrackMidiFx({ midiFx, notes: many, pass: PASS });
        const again = applyTrackMidiFx({ midiFx, notes: many, pass: PASS });
        const next = applyTrackMidiFx({ midiFx, notes: many, pass: { ...PASS, absoluteOccurrenceIndex: 1 } });
        expect(again.map((entry) => entry.id)).toEqual(first.map((entry) => entry.id));
        expect(first.length).toBeGreaterThan(70);
        expect(first.length).toBeLessThan(130);
        expect(next.map((entry) => entry.id)).not.toEqual(first.map((entry) => entry.id));
    });
});

describe('applyTrackMidiFx chain', () => {
    it('skips a bypassed device', () => {
        const result = applyTrackMidiFx({
            midiFx: [device('velocity', { scale: 0.1 }, { bypassed: true })],
            notes: CHORD,
            pass: PASS,
        });
        expect(result).toBe(CHORD);
    });

    it('runs devices in chain order', () => {
        const boost = device('velocity', { scale: 2, offset: 0 });
        const cut = device('velocity', { scale: 1, offset: -64 }, { id: 'fx-cut' });
        const input = [note('a', 60, 0, 1, 100)];
        const boostThenCut = applyTrackMidiFx({ midiFx: [boost, cut], notes: input, pass: PASS });
        const cutThenBoost = applyTrackMidiFx({ midiFx: [cut, boost], notes: input, pass: PASS });
        expect(boostThenCut[0]!.velocity).toBe(63);
        expect(cutThenBoost[0]!.velocity).toBe(72);
    });
});
