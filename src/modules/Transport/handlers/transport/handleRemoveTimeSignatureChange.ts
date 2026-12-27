import { createHandler } from '#/utils/createHandler';

import { findTimeSignatureChangeAt, timeSignatureChangesEqual } from '../../models/TimeSignatureChangeEdits';
import { getTimeSignatureChanges } from '../../useCases/timeSignatureChanges/getTimeSignatureChanges';
import { removeTimeSignatureChange } from '../../useCases/timeSignatureChanges/removeTimeSignatureChange';

import { isTimeSignatureChangeSessionEntry } from './isTimeSignatureChangeSessionEntry';
import {
    findRemoveRefusal,
    projectRemovedChanges,
    readPlannedTimeSignatureChanges,
} from './plannedTimeSignatureChanges';

export const handleRemoveTimeSignatureChange = createHandler<'removeTimeSignatureChange'>({
    validate: (action, context) => findRemoveRefusal(action, context) === null,
    validationRefusalReason: findRemoveRefusal,
    validateSessionEntry: isTimeSignatureChangeSessionEntry,
    execute: (action) => {
        removeTimeSignatureChange(action.payload.beat);
    },
    isNoop: (action) => findTimeSignatureChangeAt(getTimeSignatureChanges(), action.payload.beat) === undefined,
    describe: (action, context) => {
        const label = `Remove time signature change at beat ${String(action.payload.beat)}`;
        const before = readPlannedTimeSignatureChanges(context);
        const after = projectRemovedChanges(action, context);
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
