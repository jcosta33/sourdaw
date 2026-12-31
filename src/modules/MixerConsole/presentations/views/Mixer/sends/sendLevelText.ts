import { dbToGain, formatDecibels, gainToDb, SEND_LEVEL_LAW } from '#/utils/audioLevelLaw';
import { readTypedDecibels } from '#/utils/typedDecibels';

/** A stored send level as its row reads it: decibels with a true minus sign, or `Off` for a closed send. */
export function printSendLevel(level: number): string {
    if (level <= 0) {
        return 'Off';
    }
    const figure = formatDecibels(gainToDb(level));
    // A hair under unity rounds to a minus zero.
    if (figure === '-0.0') {
        return '0.0';
    }
    return figure.replaceAll('-', '−');
}

/**
 * The stored level that typed text asks for: decibels held to the send law's range, silence for `off` or minus
 * infinity, and `null` for text that is no level.
 */
export function readSendLevel(text: string): number | null {
    if (/^off$/i.test(text.trim())) {
        return 0;
    }
    const db = readTypedDecibels(text);
    if (db === null) {
        return null;
    }
    if (db === Number.NEGATIVE_INFINITY) {
        return 0;
    }
    return dbToGain(Math.min(SEND_LEVEL_LAW.ceilingDb, Math.max(SEND_LEVEL_LAW.floorDb, db)));
}
