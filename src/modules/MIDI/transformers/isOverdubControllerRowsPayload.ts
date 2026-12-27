import { isMidiNoteSnapshot } from './isMidiNoteSnapshot';

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function isCcRow(value: unknown): boolean {
    return (
        isRecord(value) &&
        typeof value.id === 'string' &&
        isFiniteNumber(value.controller) &&
        isFiniteNumber(value.value) &&
        isFiniteNumber(value.beat) &&
        isFiniteNumber(value.channel)
    );
}

function isPitchBendRow(value: unknown): boolean {
    return (
        isRecord(value) &&
        typeof value.id === 'string' &&
        isFiniteNumber(value.value) &&
        isFiniteNumber(value.beat) &&
        isFiniteNumber(value.channel)
    );
}

function isClipRows(value: unknown): boolean {
    if (
        !isRecord(value) ||
        typeof value.clipId !== 'string' ||
        !Array.isArray(value.cc) ||
        !value.cc.every(isCcRow) ||
        !Array.isArray(value.pitchBend) ||
        !value.pitchBend.every(isPitchBendRow)
    ) {
        return false;
    }
    if (Object.hasOwn(value, 'notes') && value.notes !== undefined && !isMidiNoteSnapshot(value.notes)) {
        return false;
    }
    return true;
}

function hasDistinctRowIds(clips: readonly JsonRecord[]): boolean {
    const ids: unknown[] = [];
    for (const clip of clips) {
        if (Array.isArray(clip.notes)) {
            for (const note of clip.notes as JsonRecord[]) {
                ids.push(note.id);
            }
        }
        for (const row of clip.cc as JsonRecord[]) {
            ids.push(row.id);
        }
        for (const row of clip.pitchBend as JsonRecord[]) {
            ids.push(row.id);
        }
    }
    return new Set(ids).size === ids.length;
}

/**
 * Whether an `appendOverdubControllers` payload is well formed: every clip names
 * its rows with finite numbers and a string id, and no id repeats across the
 * pass, because the inverse removes rows by id.
 */
export function isOverdubControllerRowsPayload(payload: unknown): boolean {
    if (!isRecord(payload) || !Array.isArray(payload.clips) || !payload.clips.every(isClipRows)) {
        return false;
    }
    return hasDistinctRowIds(payload.clips as JsonRecord[]);
}
