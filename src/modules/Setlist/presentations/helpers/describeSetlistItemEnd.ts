type SetlistItemEnd = {
    estimatedDuration: number;
    autoStop: boolean;
    gapSeconds: number;
    autoAdvance: boolean;
    isLast: boolean;
};

/** Asks in the order playback does when a song's time is up, so the sentence cannot promise something else. */
export const describeSetlistItemEnd = ({
    estimatedDuration,
    autoStop,
    gapSeconds,
    autoAdvance,
    isLast,
}: SetlistItemEnd): string => {
    if (estimatedDuration <= 0) {
        return 'Plays on';
    }
    if (autoStop) {
        return 'Stops at the end';
    }
    if (!autoAdvance) {
        return 'Plays on';
    }
    if (isLast) {
        return 'Stops at the end';
    }
    if (gapSeconds <= 0) {
        return 'Goes on at once';
    }
    return `Goes on after ${gapSeconds} s`;
};
