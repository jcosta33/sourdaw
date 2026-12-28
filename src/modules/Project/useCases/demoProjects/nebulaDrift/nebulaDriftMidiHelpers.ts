import { note } from '../demoUtils/note';

import type { MidiNote } from '../../../models/DemoProjectTypes';

export type HumanizeInput = readonly [pitch: number, beat: number, duration: number, velocity: number, salt: number];

export function humanize([pitch, beat, duration, velocity, salt]: HumanizeInput): MidiNote {
    const timingOffset = ((salt * 19) % 37) / 95 - 0.2;
    const durationVariance = ((salt * 11) % 13) / 60 - 0.1;
    const velocityVariance = ((salt * 23) % 25) - 12;
    const value = Math.max(1, Math.min(127, Math.round(velocity + velocityVariance)));
    return note(pitch, Math.max(0, beat + timingOffset), Math.max(0.08, duration + durationVariance), value);
}

export function pick<T>(items: readonly T[], index: number): T {
    const item = items[index];
    if (item === undefined) {
        throw new Error(`Nebula Drift pattern index ${index} is out of range.`);
    }
    return item;
}
