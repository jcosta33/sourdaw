import { METER_FLOOR_DB } from '#/utils/audioLevelLaw';

import { formatMasterLevelDb } from './formatMasterLevelDb';
import { updateTextNode } from './updateTextNode';

type MasterLevelElements = {
    scale: HTMLElement | null;
    text: HTMLElement | null;
};

/** Writes one measured peak. `null` means nobody measured, which is not the same as silence. */
export type MasterLevelPainter = (level: number | null, elements: MasterLevelElements) => void;

const RELEASE_PER_FRAME = 0.08;

/** Where a level in dB sits on the meter's scale, from its floor (0) to full scale (1). */
export function toMeterScaleShare(db: number): number {
    return Math.min(1, Math.max(0, (db - METER_FLOOR_DB) / -METER_FLOOR_DB));
}

/** The share of the scale that a linear peak fills. */
function toScaleFraction(level: number): number {
    if (Number.isNaN(level) || level <= 0) {
        return 0;
    }
    return toMeterScaleShare(20 * Math.log10(level));
}

/**
 * The meter rises at once and falls slowly, like the track level indicator. `null` is not zero: it means
 * the engine has no meter tap at all. "−∞ dB" there would read as a genuinely silent mix and tell a user
 * whose audio is playing that the engine is dead.
 */
export function createMasterLevelPainter(): MasterLevelPainter {
    let shown = 0;
    let covered = '';

    return (level, { scale, text }) => {
        const measured = level === null ? 0 : toScaleFraction(level);
        if (level === null || measured >= shown) {
            shown = measured;
        } else {
            shown += (measured - shown) * RELEASE_PER_FRAME;
        }

        const nextCovered = `${((1 - shown) * 100).toFixed(1)}%`;
        if (scale && (nextCovered !== covered || !scale.style.getPropertyValue('--meter-covered'))) {
            covered = nextCovered;
            scale.style.setProperty('--meter-covered', nextCovered);
        }

        updateTextNode(text, level === null ? 'n/a' : `${formatMasterLevelDb(level)} dB`);
    };
}
