import { DEFAULT_NOTE_VELOCITY } from '#/utils/midiData';
import { createSeededRandom, generateSeed } from '#/utils/SeededRandom/SeededRandom';

import { type MidiNote } from '../models/MidiNote';

export const ARP_PATTERNS = ['up', 'down', 'updown', 'downup', 'random'] as const;
export const ARP_RATES = [4, 8, 16, 32] as const;

export type ArpPattern = (typeof ARP_PATTERNS)[number];
export type ArpRate = (typeof ARP_RATES)[number];

export type ArpeggioSettings = {
    pattern: ArpPattern;
    rate: ArpRate;
    octaves: number;
    gatePercent: number;
};

export function expandArpeggioPitches(notes: readonly MidiNote[], octaves: number): number[] {
    const uniquePitches = [...new Set(notes.map((node) => node.pitch))].sort((alpha, b) => alpha - b);
    const expandedPitches: number[] = [];
    for (let oct = 0; oct < octaves; oct++) {
        for (const pitch of uniquePitches) {
            const param = pitch + oct * 12;
            if (param <= 127) {
                expandedPitches.push(param);
            }
        }
    }
    return expandedPitches;
}

function shufflePitches(pitches: readonly number[], seed: number | undefined): number[] {
    // Use a seeded PRNG so the shuffle is reproducible (undo/redo,
    // tests) instead of the non-capturable Math.random().
    const rng = createSeededRandom(seed ?? generateSeed());
    const sequence = [...pitches];
    for (let index = sequence.length - 1; index > 0; index--) {
        const jIndex = Math.floor(rng() * (index + 1));
        const current = sequence[index];
        const picked = sequence[jIndex];
        if (current !== undefined && picked !== undefined) {
            sequence[index] = picked;
            sequence[jIndex] = current;
        }
    }
    return sequence;
}

const CYCLE_ORDERS: Record<ArpPattern, (pitches: readonly number[], seed: number | undefined) => number[]> = {
    up: (pitches) => [...pitches],
    down: (pitches) => [...pitches].reverse(),
    updown: (pitches) => {
        const inner = pitches.length > 2 ? pitches.slice(1, -1).reverse() : [];
        return [...pitches, ...inner];
    },
    downup: (pitches) => {
        const rev = [...pitches].reverse();
        const inner = rev.length > 2 ? rev.slice(1, -1).reverse() : [];
        return [...rev, ...inner];
    },
    random: shufflePitches,
};

export function orderArpeggioCycle(
    pattern: ArpPattern,
    pitches: readonly number[],
    seed: number | undefined
): number[] {
    return CYCLE_ORDERS[pattern](pitches, seed);
}

export function listArpeggioStepBeats(notes: readonly MidiNote[], rate: ArpRate): number[] {
    let minBeat = Infinity;
    let maxBeat = -Infinity;
    for (const node of notes) {
        if (node.startBeat < minBeat) {
            minBeat = node.startBeat;
        }
        const end = node.startBeat + node.duration;
        if (end > maxBeat) {
            maxBeat = end;
        }
    }

    const stepSize = 4 / rate;
    const beats: number[] = [];
    for (let beat = minBeat; beat < maxBeat; beat += stepSize) {
        beats.push(beat);
    }
    return beats;
}

/** Gives each step beat its pitch, repeating the cycle over the whole run. */
export function pairStepsWithPitches(
    beats: readonly number[],
    cycle: readonly number[]
): { beat: number; pitch: number }[] {
    const steps: { beat: number; pitch: number }[] = [];
    while (cycle.length > 0 && steps.length < beats.length) {
        for (const pitch of cycle) {
            const beat = beats[steps.length];
            if (beat === undefined) {
                break;
            }
            steps.push({ beat, pitch });
        }
    }
    return steps;
}

export function buildArpeggioStep(
    source: readonly MidiNote[],
    { rate, gatePercent }: Pick<ArpeggioSettings, 'rate' | 'gatePercent'>,
    startBeat: number,
    pitch: number
): Omit<MidiNote, 'id'> {
    return {
        pitch,
        startBeat,
        duration: (4 / rate) * (gatePercent / 100),
        velocity: source[0]?.velocity ?? DEFAULT_NOTE_VELOCITY,
    };
}
