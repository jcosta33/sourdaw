import { resolveConstantMeterBeatsPerBar } from './resolveConstantMeterBeatsPerBar';

type FreePassMeterTiming = {
    anchorBeat: number;
    defaultNumerator: number;
    defaultDenominator: number;
    timeSignatureChanges: Parameters<typeof resolveConstantMeterBeatsPerBar>[0]['changes'];
    isPlaying: boolean;
    isLooping: boolean;
    loopStart: number;
    loopEnd: number;
};

type FreePassSpanInput = {
    startBeat: number;
    lengthBeats: number;
    isPlaying: boolean;
    isLooping: boolean;
    loopStart: number;
    loopEnd: number;
};

function collectFreePassSpans({
    startBeat,
    lengthBeats,
    isPlaying,
    isLooping,
    loopStart,
    loopEnd,
}: FreePassSpanInput): Array<[number, number]> {
    if (lengthBeats <= 0) {
        return [];
    }
    if (!isPlaying || !isLooping || loopEnd <= loopStart || startBeat >= loopEnd) {
        return [[startBeat, startBeat + lengthBeats]];
    }
    const remaining = loopEnd - startBeat;
    if (lengthBeats <= remaining) {
        return [[startBeat, startBeat + lengthBeats]];
    }
    const spans: Array<[number, number]> = [[startBeat, loopEnd]];
    const pastFirstSeam = lengthBeats - remaining;
    const period = loopEnd - loopStart;
    const fullPasses = Math.floor(pastFirstSeam / period);
    if (fullPasses >= 1) {
        spans.push([loopStart, loopEnd]);
    }
    const tailEnd = loopStart + (pastFirstSeam - fullPasses * period);
    if (tailEnd > loopStart) {
        spans.push([loopStart, tailEnd]);
    }
    return spans;
}

export function resolveFreePassRecordedBeatsPerBar({
    selectedEnd,
    timing,
    lengthBeats,
}: {
    selectedEnd: { recordedBeatsPerBar: number | null } | null;
    timing: FreePassMeterTiming;
    lengthBeats: number;
}): number | null {
    if (selectedEnd !== null) {
        return selectedEnd.recordedBeatsPerBar;
    }
    return resolveConstantMeterBeatsPerBar({
        spans: collectFreePassSpans({
            startBeat: timing.anchorBeat,
            lengthBeats,
            isPlaying: timing.isPlaying,
            isLooping: timing.isLooping,
            loopStart: timing.loopStart,
            loopEnd: timing.loopEnd,
        }),
        changes: timing.timeSignatureChanges,
        defaultNumerator: timing.defaultNumerator,
        defaultDenominator: timing.defaultDenominator,
    });
}
