export type SetlistItemEndInput = {
    estimatedDuration: number;
    autoStop: boolean;
    gapSeconds: number;
    autoAdvance: boolean;
    isLast: boolean;
    endPassed: boolean;
    blockedByLoop: boolean;
};

export type SetlistItemEndOutcome =
    | { kind: 'play-on' }
    | { kind: 'past-end' }
    | { kind: 'loops' }
    | { kind: 'stop' }
    | { kind: 'advance'; gapSeconds: number };

/** Decides what playback does when a song reaches its estimated end, using the same precedence as the presentation wording. */
export function decideSetlistItemEnd({
    estimatedDuration,
    autoStop,
    gapSeconds,
    autoAdvance,
    isLast,
    endPassed,
    blockedByLoop,
}: SetlistItemEndInput): SetlistItemEndOutcome {
    if (estimatedDuration <= 0) {
        return { kind: 'play-on' };
    }
    if (endPassed) {
        return { kind: 'past-end' };
    }
    if (blockedByLoop) {
        return { kind: 'loops' };
    }
    if (autoStop) {
        return { kind: 'stop' };
    }
    if (!autoAdvance) {
        return { kind: 'play-on' };
    }
    if (isLast) {
        return { kind: 'stop' };
    }
    return { kind: 'advance', gapSeconds: Math.max(0, gapSeconds) };
}
