import { createExpectedValueHandler } from '#/utils/createExpectedValueHandler';
import { createExpectedValueSessionEntryValidator } from '#/utils/createExpectedValueSessionEntryValidator';

import { setClipColor } from '../../useCases/clipEditing/setClipColor';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { admitsBatchClipEdit } from './admitsBatchClipEdit';
import { readPlannedClip } from './readPlannedClip';

export const handleSetClipColor = createExpectedValueHandler<'setClipColor', string>({
    // Proven by the `canReportConflict` registry honesty spec; undo step-over (#2881) relies on it.
    canReportConflict: true,
    label: () => 'Set clip color',
    requested: (action) => action.payload.color,
    expected: (action) => action.payload.expectedColor,
    read: (action, context) => readPlannedClip(action.payload.clipId, context)?.color,
    admits: admitsBatchClipEdit,
    withExpected: (action, color, expectedColor) => ({
        type: 'setClipColor',
        payload: { clipId: action.payload.clipId, color, expectedColor },
    }),
    write: (action) => toHandlerExecutionResult(setClipColor(action.payload.clipId, action.payload.color)),
    validateSessionEntry: createExpectedValueSessionEntryValidator({
        readLeg: (action) => {
            if (action === null || action === undefined || action.type !== 'setClipColor') {
                return null;
            }
            const { clipId, color, expectedColor } = action.payload;
            return { target: clipId, value: color, expected: expectedColor };
        },
    }),
});
