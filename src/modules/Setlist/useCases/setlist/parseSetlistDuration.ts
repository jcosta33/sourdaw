import { MAX_SETLIST_ITEM_DURATION_SECONDS } from './isValidSetlistDuration';

const MINUTES_SECONDS_PATTERN = /^(\d+):([0-5]\d)$/;
const PLAIN_SECONDS_PATTERN = /^\d+$/;

export function parseSetlistDuration(raw: string): number | null {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
        return null;
    }

    const minutesSecondsMatch = MINUTES_SECONDS_PATTERN.exec(trimmed);
    let total: number;
    if (minutesSecondsMatch !== null) {
        const minutesPart = minutesSecondsMatch[1];
        const secondsPart = minutesSecondsMatch[2];
        if (minutesPart === undefined || secondsPart === undefined) {
            return null;
        }
        const minutes = Number.parseInt(minutesPart, 10);
        const seconds = Number.parseInt(secondsPart, 10);
        total = minutes * 60 + seconds;
    } else if (PLAIN_SECONDS_PATTERN.test(trimmed)) {
        total = Number.parseInt(trimmed, 10);
    } else {
        return null;
    }

    if (!Number.isSafeInteger(total) || total < 0 || total > MAX_SETLIST_ITEM_DURATION_SECONDS) {
        return null;
    }
    return total;
}
