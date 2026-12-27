/** Whether the master display's bars are withheld, because the spectrum misses part of the mix. */

/**
 * The bars go as soon as the spectrum misses part of the mix, and come back only once it has missed
 * nothing this long, so tracks changing engine never make them flicker.
 */
const WHOLE_MIX_BEFORE_BARS_MS = 250;

/** `left` is the first partial frame, `returned` the first one the bars may stand again. */
export type MasterMixChange = 'whole' | 'left' | 'withheld' | 'returned';

export type MasterMixGate = {
    check: (frameTime: DOMHighResTimeStamp) => MasterMixChange;
    /** Asks the mix too, so that a redraw ahead of the next frame never shows a partial one. */
    isWithheld: () => boolean;
};

export function createMasterMixGate(isWholeMix: () => boolean): MasterMixGate {
    /** While the bars are withheld from a partial mix, the frame time from which they may return. */
    let withheldUntil: number | null = null;

    return {
        check: (frameTime) => {
            if (!isWholeMix()) {
                const change = withheldUntil === null ? 'left' : 'withheld';
                withheldUntil = frameTime + WHOLE_MIX_BEFORE_BARS_MS;
                return change;
            }
            if (withheldUntil === null) {
                return 'whole';
            }
            if (frameTime < withheldUntil) {
                return 'withheld';
            }
            withheldUntil = null;
            return 'returned';
        },
        isWithheld: () => withheldUntil !== null || !isWholeMix(),
    };
}
