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
 * The stored level that typed text asks for: decibels held to the send law's ceiling, silence for `off` or any
 * figure at or below its floor, and `null` for text that is no level.
 */
export function readSendLevel(text: string): number | null {
    if (/^off$/i.test(text.trim())) {
        return 0;
    }
    const db = readTypedDecibels(text);
    if (db === null) {
        return null;
    }
    // The floor is where the bar's travel ends, and the bar reads that end as Off.
    if (db <= SEND_LEVEL_LAW.floorDb) {
        return 0;
    }
    return dbToGain(Math.min(SEND_LEVEL_LAW.ceilingDb, db));
}
