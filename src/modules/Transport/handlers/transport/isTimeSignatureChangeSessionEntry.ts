import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import { BEAT_EPSILON } from '../../models/TempoMap';
import {
    addTimeSignatureChangeTo,
    MAX_TIME_SIGNATURE_NUMERATOR,
    MIN_TIME_SIGNATURE_NUMERATOR,
    removeTimeSignatureChangeFrom,
    TIME_SIGNATURE_DENOMINATORS,
    timeSignatureChangesEqual,
} from '../../models/TimeSignatureChangeEdits';
import { type TimeSignatureChange } from '../../models/TimeSignatureMap';

const CHANGE_KEYS = ['id', 'beat', 'numerator', 'denominator'];

function isWholeMeterPart(value: unknown): boolean {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 32;
}

function isTimeSignatureChange(value: unknown): value is TimeSignatureChange {
    return (
        isRecord(value) &&
        Object.keys(value).length === CHANGE_KEYS.length &&
        CHANGE_KEYS.every((key) => Object.hasOwn(value, key)) &&
        typeof value.id === 'string' &&
        value.id.length > 0 &&
        typeof value.beat === 'number' &&
        Number.isFinite(value.beat) &&
        value.beat >= 0 &&
        isWholeMeterPart(value.numerator) &&
        isWholeMeterPart(value.denominator)
    );
}

function isChangeList(value: unknown): value is TimeSignatureChange[] {
    return Array.isArray(value) && value.every(isTimeSignatureChange);
}

/** A saved restore carries exactly two valid change lists and nothing else. */
export function isRestoreTimeSignatureChangesPayload(payload: unknown): boolean {
    return (
        isRecord(payload) &&
        Object.keys(payload).length === 2 &&
        isChangeList(payload.expected) &&
        isChangeList(payload.replacement)
    );
}

/** What a meter-change action makes of a change list, or null for any other action. */
function applyEdit(action: AppAction, changes: readonly TimeSignatureChange[]): readonly TimeSignatureChange[] | null {
    if (action.type === 'addTimeSignatureChange') {
        return addTimeSignatureChangeTo(
            changes,
            action.payload.beat,
            action.payload.numerator,
            action.payload.denominator
        );
    }
    if (action.type === 'removeTimeSignatureChange') {
        return removeTimeSignatureChangeFrom(changes, action.payload.beat);
    }
    return null;
}

/**
 * The payload rules a meter-change handler refuses on without the live list: the same numerator,
 * denominator and beat bounds `findAddRefusal` and `findRemoveRefusal` hold, as far as the saved
 * action alone can show them. A meter change never sits at the project start.
 */
function isReplayableMeterEdit(action: AppAction): boolean {
    if (action.type === 'removeTimeSignatureChange') {
        return Number.isFinite(action.payload.beat) && action.payload.beat > BEAT_EPSILON;
    }
    if (action.type !== 'addTimeSignatureChange') {
        return false;
    }
    const { beat, numerator, denominator } = action.payload;
    return (
        Number.isFinite(beat) &&
        beat > BEAT_EPSILON &&
        Number.isInteger(numerator) &&
        numerator >= MIN_TIME_SIGNATURE_NUMERATOR &&
        numerator <= MAX_TIME_SIGNATURE_NUMERATOR &&
        (TIME_SIGNATURE_DENOMINATORS as readonly number[]).includes(denominator)
    );
}

/**
 * A saved meter-change edit is replayable only when its undo and redo are the two directions of one
 * restore, and the redo's replacement is exactly what this edit makes of the list the redo expects.
 * An edit that changed nothing records neither.
 */
export function isTimeSignatureChangeSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (inverseAction === null) {
        return redoAction === undefined && isReplayableMeterEdit(action);
    }
    if (inverseAction.type !== 'restoreTimeSignatureChanges' || redoAction?.type !== 'restoreTimeSignatureChanges') {
        return false;
    }
    const inverse = inverseAction.payload;
    const redo = redoAction.payload;
    if (!isRestoreTimeSignatureChangesPayload(inverse) || !isRestoreTimeSignatureChangesPayload(redo)) {
        return false;
    }
    const made = applyEdit(action, redo.expected);
    return (
        made !== null &&
        timeSignatureChangesEqual(inverse.expected, redo.replacement) &&
        timeSignatureChangesEqual(inverse.replacement, redo.expected) &&
        timeSignatureChangesEqual(made, redo.replacement) &&
        !timeSignatureChangesEqual(redo.expected, redo.replacement)
    );
}
