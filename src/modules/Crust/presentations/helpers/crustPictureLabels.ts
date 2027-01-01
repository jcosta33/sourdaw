import { type CrustAlgorithm, type CrustPatch } from '../../models/CrustPatch';

const BAND_COLOURS = [
    'var(--color-part-coral)',
    'var(--color-part-pink)',
    'var(--color-part-lavender)',
    'var(--color-part-indigo)',
    'var(--color-part-steel)',
];

/** A change smaller than this reads as none. */
const LEAST_CHANGE_DB = 0.05;

/** How close two figures of one line may stand, from the middle of one to the middle of the other. */
const FIGURE_GAP = 44;
/** How far apart two lines of figures stand once they no longer run into each other. */
const FIGURE_HEIGHT = 11;

/** Of figures given in the order they matter, each that runs into none kept before it. */
export function crustClearFigures<Figure extends { x: number; y: number }>(figures: readonly Figure[]): Figure[] {
    const kept: Figure[] = [];
    for (const figure of figures) {
        const isClear = kept.every(
            (other) => Math.abs(other.x - figure.x) >= FIGURE_GAP || Math.abs(other.y - figure.y) >= FIGURE_HEIGHT
        );
        if (isClear) {
            kept.push(figure);
        }
    }
    return kept;
}

/** One band is the whole device, so it takes the device's own colour. */
export function crustBandColour(band: number, bandCount: number): string {
    const colour = bandCount === 1 ? 'var(--color-device-crust)' : BAND_COLOURS[band];
    if (colour === undefined) {
        throw new Error(`Crust has no colour for band ${band}`);
    }
    return colour;
}

export const crustFrequencyName = (hz: number): string =>
    hz >= 1_000 ? `${Number((hz / 1_000).toFixed(2))} kHz` : `${Math.round(hz)} Hz`;

export const crustLevelDb = (gain: number): number => 20 * Math.log10(gain);

export const crustIsTaking = (db: number): boolean => db < -LEAST_CHANGE_DB;

export const crustGainFigure = (db: number): string => (crustIsTaking(db) ? `−${(-db).toFixed(1)} dB` : '0 dB');

export function crustBandsName(multiBand: CrustPatch['multiBand'], splitsHz: readonly number[]): string {
    const counts: Record<CrustPatch['multiBand'], string> = {
        wideband: 'One band',
        '3band': '3 bands',
        '5band': '5 bands',
    };
    const names = splitsHz.map(crustFrequencyName);
    const last = names.pop();

    if (last === undefined) {
        return `${counts[multiBand]} from 20 Hz to 20 kHz`;
    }
    return `${counts[multiBand]}, split at ${names.join(', ')} and ${last}`;
}

/** A place between hard left at -45 degrees and hard right at 45. */
export function crustPanName(pan: number): string {
    if (Math.round(pan) === 0) {
        return 'Center';
    }
    return `${Math.round(Math.abs(pan) / 0.45)}% ${pan < 0 ? 'left' : 'right'}`;
}

export function crustAlgorithmName(algorithm: CrustAlgorithm): string {
    const names: Record<CrustAlgorithm, string> = {
        transparent: 'Transparent',
        punchy: 'Punchy',
        dynamic: 'Dynamic',
        allround: 'Allround',
        aggressive: 'Aggressive',
        bus: 'Bus',
        safe: 'Safe',
        wall: 'Wall',
    };

    return names[algorithm];
}
