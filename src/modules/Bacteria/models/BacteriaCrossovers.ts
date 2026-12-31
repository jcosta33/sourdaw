import { projectBacteriaParameters } from '#/utils/bacteriaParameterReplay';

import { DEFAULT_PATCH } from './BacteriaPatch';

export const CROSSOVER_FREQ_KEYS = [
    'crossoverFreq1',
    'crossoverFreq2',
    'crossoverFreq3',
    'crossoverFreq4',
    'crossoverFreq5',
] as const;

/** The engine holds every corner inside this range. */
const MIN_CORNER_HZ = 20;
const MAX_CORNER_HZ = 20_000;

/** The engine's rule for one corner write: it keeps its value and the others yield, so all five stay ascending. */
export function writeCrossover(corners: readonly number[], index: number, frequency: number): number[] {
    const written = Math.max(MIN_CORNER_HZ, Math.min(MAX_CORNER_HZ, frequency));
    return corners.map((corner, position) => {
        if (position < index) {
            return Math.min(corner, written);
        }
        if (position > index) {
            return Math.max(corner, written);
        }
        return written;
    });
}

/** Each corner beside the id it is saved and sent under. */
export function keyCrossovers(corners: readonly number[]) {
    return CROSSOVER_FREQ_KEYS.map((key, index) => [key, corners[index] ?? DEFAULT_PATCH[key]] as const);
}

/** The five corners as saved, with the default for each one the device saves no value for. */
export function readSavedCrossovers(saved: Readonly<Record<string, number>>): number[] {
    return CROSSOVER_FREQ_KEYS.map((key) => saved[key] ?? DEFAULT_PATCH[key]);
}

/** The five corners the engine plays after it builds the device from these saved values. */
export function readPlayedCrossovers(saved: Readonly<Record<string, number>>): number[] {
    let played: number[] = CROSSOVER_FREQ_KEYS.map((key) => DEFAULT_PATCH[key]);
    for (const [paramId, value] of Object.entries(projectBacteriaParameters(saved))) {
        const index = CROSSOVER_FREQ_KEYS.findIndex((key) => key === paramId);
        if (index >= 0 && Number.isFinite(value)) {
            played = writeCrossover(played, index, value);
        }
    }
    return played;
}

/**
 * What to send the engine for the corners after an undoable write left the device saving `saved`, where
 * `before` holds what each written parameter was. Only played values go: they ascend, so they arrive in
 * any write order. A corner the write left alone goes too when it plays something other than it saves,
 * on either side of the write, because writing the others does not put it back.
 */
export function replayCrossovers(
    saved: Readonly<Record<string, number>>,
    before: Readonly<Record<string, number | null>>
): Record<string, number> {
    if (!CROSSOVER_FREQ_KEYS.some((key) => Object.hasOwn(before, key))) {
        return {};
    }
    const previous = new Map(Object.entries(saved));
    for (const key of CROSSOVER_FREQ_KEYS) {
        const value = before[key];
        if (value === null) {
            previous.delete(key);
        } else if (value !== undefined) {
            previous.set(key, value);
        }
    }
    const was = Object.fromEntries(previous);
    const [playedBefore, savedBefore] = [readPlayedCrossovers(was), readSavedCrossovers(was)];
    const savedNow = readSavedCrossovers(saved);
    const sent = keyCrossovers(readPlayedCrossovers(saved)).filter(
        ([key, value], index) =>
            Object.hasOwn(before, key) || value !== savedNow[index] || playedBefore[index] !== savedBefore[index]
    );
    return Object.fromEntries(sent);
}

/**
 * Where moving one on-screen corner leaves all five. It stops at its on-screen
 * neighbours, and the corners beyond the band count move with it.
 */
export function moveCrossover(
    played: readonly number[],
    bandCount: number,
    index: number,
    frequency: number
): number[] {
    const below = played[index - 1] ?? MIN_CORNER_HZ;
    let above = MAX_CORNER_HZ;
    if (index < bandCount - 2) {
        above = played[index + 1] ?? MAX_CORNER_HZ;
    }
    return writeCrossover(played, index, Math.max(below, Math.min(above, frequency)));
}
