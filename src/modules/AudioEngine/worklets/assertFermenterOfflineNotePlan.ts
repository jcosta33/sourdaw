import { type FermenterOfflineNote } from '../models/FermenterOfflineNotes';

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

function isMidiInteger(value: unknown, max: number): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function hasValidPayload(value: Record<string, unknown>): boolean {
    if (!isMidiInteger(value.note, 127)) {
        return false;
    }
    if (value.type === 'noteExpression') {
        return (
            isMidiInteger(value.channel, 15) &&
            isFiniteNumber(value.bendSemitones) &&
            isFiniteNumber(value.pressure) &&
            isFiniteNumber(value.slide)
        );
    }
    if (value.channel !== undefined && !isMidiInteger(value.channel, 15)) {
        return false;
    }
    if (value.type === 'noteOff') {
        return true;
    }
    return value.type === 'noteOn' && isFiniteNumber(value.velocity) && value.velocity >= 0 && value.velocity <= 127;
}

function isOfflineNote(value: unknown): value is FermenterOfflineNote {
    return isRecord(value) && isMidiInteger(value.sampleFrame, Number.MAX_SAFE_INTEGER) && hasValidPayload(value);
}

export function assertFermenterOfflineNotePlan(notes: unknown): asserts notes is readonly FermenterOfflineNote[] {
    const candidatePlan: unknown = notes;
    if (!Array.isArray(candidatePlan)) {
        throw new TypeError('Invalid Fermenter offline note plan');
    }
    let previousFrame = 0;
    for (const note of candidatePlan) {
        const candidate: unknown = note;
        if (!isOfflineNote(candidate) || candidate.sampleFrame < previousFrame) {
            throw new Error('Invalid Fermenter offline note plan');
        }
        previousFrame = candidate.sampleFrame;
    }
}
