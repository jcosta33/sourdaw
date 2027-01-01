export const DIAL_WIDTH = 1168;
export const DIAL_HEIGHT = 584;
export const NEEDLE_CX = 584;
export const NEEDLE_CY = 584;
export const NEEDLE_RIM_RADIUS = 578;
export const NEEDLE_FIELD_RADIUS = 524;
export const NEEDLE_HUB_RADIUS = 196;
export const NEEDLE_MAX_CENTS = 50;
export const NEEDLE_MAX_ANGLE_DEG = 85;
export const HISTORY_SPAN_MS = 5000;
export const HISTORY_GAP_THRESHOLD_MS = 180;

export type NeedleZone = 'tight' | 'usable' | 'far';

export type NeedleSampleEntry = {
    timeMs: number;
    cents: number;
    confidence: number;
};

export type NeedleGapEntry = {
    timeMs: number;
    gap: true;
};

export type NeedleHistoryEntry = NeedleSampleEntry | NeedleGapEntry;

export type NeedleHistorySegment = {
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    zone: NeedleZone;
    lineWidth: number;
};

export function clampCents(cents: number): number {
    if (!Number.isFinite(cents)) {
        return 0;
    }
    return Math.max(-NEEDLE_MAX_CENTS, Math.min(NEEDLE_MAX_CENTS, cents));
}

export function clampConfidence(confidence: number): number {
    if (!Number.isFinite(confidence)) {
        return 0;
    }
    return Math.max(0, Math.min(1, confidence));
}

export function classifyNeedleZone(cents: number): NeedleZone {
    const absolute = Math.abs(cents);
    if (absolute <= 2) {
        return 'tight';
    }
    if (absolute <= 10) {
        return 'usable';
    }
    return 'far';
}

export function centsToAngleRad(cents: number): number {
    return (clampCents(cents) / NEEDLE_MAX_CENTS) * NEEDLE_MAX_ANGLE_DEG * (Math.PI / 180);
}

export function polarToDialPoint(cents: number, radius: number): { x: number; y: number } {
    const angle = centsToAngleRad(cents);
    return {
        x: NEEDLE_CX + radius * Math.sin(angle),
        y: NEEDLE_CY - radius * Math.cos(angle),
    };
}

export function historyRadiusAtTime(
    sampleTimeMs: number,
    nowMs: number,
    outerRadius = NEEDLE_FIELD_RADIUS
): number {
    const age = Math.max(0, Math.min(HISTORY_SPAN_MS, nowMs - sampleTimeMs));
    const fraction = age / HISTORY_SPAN_MS;
    return outerRadius - (outerRadius - NEEDLE_HUB_RADIUS) * fraction;
}

export function computeTargetHz(frequency: number, cents: number): number {
    return frequency / 2 ** (cents / 1200);
}

export function formatSignedCents(cents: number): string {
    const sign = cents >= 0 ? '+' : '\u2212';
    return `${sign}${Math.abs(cents).toFixed(1)}`;
}

function isGapEntry(entry: NeedleHistoryEntry): entry is NeedleGapEntry {
    return 'gap' in entry;
}

export function pruneNeedleHistory(entries: NeedleHistoryEntry[], nowMs: number): void {
    const cutoff = nowMs - HISTORY_SPAN_MS;
    while (entries.length > 0) {
        const first = entries[0];
        if (!first || (first.timeMs >= cutoff && !isGapEntry(first))) {
            break;
        }
        entries.shift();
    }
}

export function recordNeedleSample(
    entries: NeedleHistoryEntry[],
    sample: { timeMs: number; active: boolean; cents: number; confidence: number }
): void {
    const { timeMs, active, cents, confidence } = sample;
    if (!Number.isFinite(timeMs)) {
        return;
    }
    const last = entries[entries.length - 1];
    if (last && timeMs < last.timeMs) {
        return;
    }
    if (!active) {
        if (last && !isGapEntry(last)) {
            entries.push({ timeMs, gap: true });
        }
        pruneNeedleHistory(entries, timeMs);
        return;
    }
    const clampedCents = clampCents(cents);
    const clampedConfidence = clampConfidence(confidence);
    if (last && !isGapEntry(last)) {
        if (timeMs === last.timeMs) {
            last.cents = clampedCents;
            last.confidence = clampedConfidence;
            pruneNeedleHistory(entries, timeMs);
            return;
        }
        if (timeMs - last.timeMs > HISTORY_GAP_THRESHOLD_MS) {
            entries.push({ timeMs: last.timeMs, gap: true });
        }
    }
    entries.push({
        timeMs,
        cents: clampedCents,
        confidence: clampedConfidence,
    });
    pruneNeedleHistory(entries, timeMs);
}

export function buildNeedleHistorySegments(
    entries: readonly NeedleHistoryEntry[],
    nowMs: number,
    outerRadius = NEEDLE_FIELD_RADIUS
): NeedleHistorySegment[] {
    const segments: NeedleHistorySegment[] = [];
    for (let index = 1; index < entries.length; index += 1) {
        const older = entries[index - 1];
        const newer = entries[index];
        if (!older || !newer || isGapEntry(older) || isGapEntry(newer)) {
            continue;
        }
        if (newer.timeMs - older.timeMs > HISTORY_GAP_THRESHOLD_MS) {
            continue;
        }
        const olderRadius = historyRadiusAtTime(older.timeMs, nowMs, outerRadius);
        const newerRadius = historyRadiusAtTime(newer.timeMs, nowMs, outerRadius);
        const start = polarToDialPoint(older.cents, olderRadius);
        const end = polarToDialPoint(newer.cents, newerRadius);
        const averageCents = (older.cents + newer.cents) / 2;
        const averageConfidence = (older.confidence + newer.confidence) / 2;
        segments.push({
            x1: start.x,
            y1: start.y,
            x2: end.x,
            y2: end.y,
            zone: classifyNeedleZone(averageCents),
            lineWidth: 1 + 3.5 * averageConfidence,
        });
    }
    return segments;
}
