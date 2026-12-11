import { createHandler } from '#/utils/createHandler';

import { findTimeSignatureChangeAt, timeSignatureChangesEqual } from '../../models/TimeSignatureChangeEdits';
import { addTimeSignatureChange } from '../../useCases/timeSignatureChanges/addTimeSignatureChange';
import { getTimeSignatureChanges } from '../../useCases/timeSignatureChanges/getTimeSignatureChanges';

import { isTimeSignatureChangeSessionEntry } from './isTimeSignatureChangeSessionEntry';
import { findAddRefusal, projectAddedChanges, readPlannedTimeSignatureChanges } from './plannedTimeSignatureChanges';

export const handleAddTimeSignatureChange = createHandler<'addTimeSignatureChange'>({
    validate: (action, context) => findAddRefusal(action, context) === null,
    validationRefusalReason: findAddRefusal,
    validateSessionEntry: isTimeSignatureChangeSessionEntry,
    execute: (action) => {
        addTimeSignatureChange(action.payload.beat, action.payload.numerator, action.payload.denominator);
    },
    isNoop: (action) => {
        const existing = findTimeSignatureChangeAt(getTimeSignatureChanges(), action.payload.beat);
        return (
            existing !== undefined &&
            existing.numerator === action.payload.numerator &&
            existing.denominator === action.payload.denominator
        );
    },
    // The inverse and the redo are exact conditional restores of the whole list, read as the earlier
    // actions of the batch leave it, so a second change in one batch undoes to the state it found.
    describe: (action, context) => {
        const label = `Set time signature ${String(action.payload.numerator)}/${String(action.payload.denominator)} at beat ${String(action.payload.beat)}`;
        const before = readPlannedTimeSignatureChanges(context);
        const after = projectAddedChanges(action, context);
        if (timeSignatureChangesEqual(before, after)) {
            return { label, inverseAction: null };
        }
        return {
            label,
            inverseAction: { type: 'restoreTimeSignatureChanges', payload: { expected: after, replacement: before } },
            redoAction: { type: 'restoreTimeSignatureChanges', payload: { expected: before, replacement: after } },
        };
    },
    undoable: true,
});
