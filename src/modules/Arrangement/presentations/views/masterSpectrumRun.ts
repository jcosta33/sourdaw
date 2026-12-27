/** What the last readings of the master's spectrum say: whether it has bars, and whether their fall is over. */

import { type MasterSpectrum } from './masterDisplaySource';

/**
 * The analyser smooths from read to read by 0.8: after 40 reads, a full bar has fallen through its
 * whole 70 dB range. Its 4096-sample window (85 ms at 48 kHz) still holds sound for about 10 reads at
 * 120 Hz after the level is silent, and the fall starts only once those have passed.
 */
const SETTLING_READS = 52;
/** An analyser's first frame trails the level, so it is empty this long before the bars go. */
const EMPTY_BEFORE_BLANK_MS = 250;

/** Draw the bars, draw none, or stop because the fall is over. */
export type MasterSpectrumReading = 'bars' | 'blank' | 'over';

export type MasterSpectrumRun = {
    take: (spectrum: MasterSpectrum, frameTime: DOMHighResTimeStamp, isSounding: boolean) => MasterSpectrumReading;
    /** Measured level with no frequencies to show, as under the native engine: nothing is drawn. */
    isBlank: () => boolean;
    /** The output sounds, so a fall starts over. */
    hearSound: () => void;
    /** Ends a wait for an empty spectrum to stay empty. */
    endWait: () => void;
    forget: () => void;
};

export function createMasterSpectrumRun(): MasterSpectrumRun {
    let isBlank = false;
    let emptySince: number | null = null;
    let readsSinceSilence = 0;

    return {
        take: (spectrum, frameTime, isSounding) => {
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
                    return 'over';
                }
            }

            return isBlank ? 'blank' : 'bars';
        },
        isBlank: () => isBlank,
        hearSound: () => {
            readsSinceSilence = 0;
        },
        endWait: () => {
            emptySince = null;
        },
        forget: () => {
            isBlank = false;
            emptySince = null;
        },
    };
}
