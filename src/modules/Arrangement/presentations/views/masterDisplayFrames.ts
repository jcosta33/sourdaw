/**
 * When the master display draws. It follows what comes out of the master, so live notes and tails
 * after a stop move it too. Silent, it reads the level and nothing else.
 */

import { dbToGain, METER_FLOOR_DB } from '#/utils/audioLevelLaw';

export type MasterSpectrum = { data: Uint8Array<ArrayBuffer>; sampleRate: number };

export type MasterDisplayEffects = {
    /** The output meter's reading for this frame, or `null` where nothing measures. */
    readLevel: (frameTime: DOMHighResTimeStamp) => number | null;
    /** `null` where there is no analyser to read. */
    readSpectrum: () => MasterSpectrum | null;
    /** `null` draws the display at rest. */
    paint: (spectrum: MasterSpectrum | null) => void;
    clear: () => void;
};

export type MasterDisplayViewer = {
    isSelected: boolean;
    prefersReducedMotion: boolean;
    isHidden: boolean;
};

/** A level under the bottom of every meter counts as silence. */
const SILENT_LEVEL = dbToGain(METER_FLOOR_DB);
/** Just under 1/30 s, so that two frames of a 60 Hz screen are not missed by rounding. */
const QUIET_INTERVAL_MS = 1000 / 30 - 1;
/**
 * The analyser smooths from read to read by 0.8: after this many, a full bar has fallen through its
 * whole 70 dB range.
 */
const SETTLING_READS = 40;
/** An analyser's first frame trails the level, so it is empty this long before the bars go. */
const EMPTY_BEFORE_BLANK_MS = 250;

export type MasterDisplayFrames = {
    step: (frameTime: DOMHighResTimeStamp, viewer: MasterDisplayViewer) => void;
    /** For a change of what is drawn: at once while at rest, else with the next frame. */
    redraw: () => void;
};

export function createMasterDisplayFrames(effects: MasterDisplayEffects): MasterDisplayFrames {
    let isAwake = false;
    let isDrawingSpectrum = false;
    let isStale = false;
    /** Measured level with no frequencies to show, as under the native engine: nothing is drawn. */
    let isBlank = false;
    let isRefused = false;
    let emptySince: number | null = null;
    let drawnAt = Number.NEGATIVE_INFINITY;
    let readsSinceSilence = 0;

    const rest = (): void => {
        if (isBlank) {
            effects.clear();
        } else {
            effects.paint(null);
        }
        isDrawingSpectrum = false;
        isStale = false;
    };

    const sleep = (): void => {
        isAwake = false;
        emptySince = null;
        if (isDrawingSpectrum || isStale) {
            rest();
        }
    };

    const readSpectrum = (): MasterSpectrum | null => {
        try {
            return effects.readSpectrum();
        } catch {
            return null;
        }
    };

    const drawSpectrum = (frameTime: number, isSounding: boolean): void => {
        const spectrum = readSpectrum();
        if (spectrum === null) {
            isRefused = true;
            sleep();
            return;
        }

        const isEmpty = spectrum.data.every((level) => level === 0);
        if (!isEmpty) {
            isBlank = false;
            emptySince = null;
        } else if (isSounding) {
            emptySince ??= frameTime;
            isBlank ||= frameTime - emptySince >= EMPTY_BEFORE_BLANK_MS;
        } else {
            emptySince = null;
        }

        if (!isSounding) {
            readsSinceSilence += 1;
            if (isEmpty || readsSinceSilence >= SETTLING_READS) {
                isStale = true;
                sleep();
                return;
            }
        }

        if (isBlank) {
            effects.clear();
        } else {
            effects.paint(spectrum);
        }
        drawnAt = frameTime;
        isDrawingSpectrum = true;
        isStale = false;
    };

    return {
        step: (frameTime, { isSelected, prefersReducedMotion, isHidden }) => {
            if (isHidden) {
                return;
            }

            const level = effects.readLevel(frameTime);
            const isSounding = level !== null && level > SILENT_LEVEL;
            if (isSounding) {
                isAwake = !isRefused;
                readsSinceSilence = 0;
            } else {
                isRefused = false;
            }

            if (level === null || !isAwake) {
                sleep();
                return;
            }

            // With reduced motion the quiet display stands still.
            if (prefersReducedMotion && !isSelected) {
                if (isStale || isDrawingSpectrum) {
                    rest();
                }
                isAwake = isSounding;
                return;
            }

            if (!isStale && !isSelected && frameTime - drawnAt < QUIET_INTERVAL_MS) {
                return;
            }
            drawSpectrum(frameTime, isSounding);
        },
        redraw: () => {
            isStale = true;
            if (!isDrawingSpectrum) {
                rest();
            }
        },
    };
}
