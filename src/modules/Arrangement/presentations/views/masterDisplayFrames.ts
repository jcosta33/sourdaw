/**
 * When the master display draws. It follows what comes out of the master, so live notes and tails
 * after a stop move it too. Silent, it reads the level and nothing else.
 */

import { dbToGain, METER_FLOOR_DB } from '#/utils/audioLevelLaw';

import { type MasterDisplaySource, type MasterSpectrum } from './masterDisplaySource';

export type MasterDisplayEffects = MasterDisplaySource & {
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
 * The analyser smooths from read to read by 0.8: after 40 reads, a full bar has fallen through its
 * whole 70 dB range. Its 4096-sample window (85 ms at 48 kHz) still holds sound for about 10 reads at
 * 120 Hz after the level is silent, and the fall starts only once those have passed.
 */
const SETTLING_READS = 52;
/** An analyser's first frame trails the level, so it is empty this long before the bars go. */
const EMPTY_BEFORE_BLANK_MS = 250;
/**
 * The bars go as soon as the spectrum misses part of the mix, and come back only once it has missed
 * nothing this long, so tracks changing engine never make them flicker.
 */
const WHOLE_MIX_BEFORE_BARS_MS = 250;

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
    /** While the bars are withheld from a partial mix, the frame time from which they may return. */
    let withheldUntil: number | null = null;

    const rest = (): void => {
        // Asked here too, so that a redraw ahead of the next frame never shows a partial mix.
        if (isBlank || withheldUntil !== null || !effects.isSpectrumWholeMix()) {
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

    /** Clears the bars the moment the mix is partial and says whether they are still withheld. */
    const withholdsBars = (frameTime: number): boolean => {
        if (!effects.isSpectrumWholeMix()) {
            if (withheldUntil === null) {
                isAwake = false;
                isDrawingSpectrum = false;
                isStale = false;
                isBlank = false;
                isRefused = false;
                emptySince = null;
                effects.clear();
            }
            withheldUntil = frameTime + WHOLE_MIX_BEFORE_BARS_MS;
            return true;
        }
        if (withheldUntil === null) {
            return false;
        }
        if (frameTime < withheldUntil) {
            return true;
        }
        withheldUntil = null;
        isStale = true;
        return false;
    };

    return {
        step: (frameTime, { isSelected, prefersReducedMotion, isHidden }) => {
            if (isHidden || withholdsBars(frameTime)) {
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
