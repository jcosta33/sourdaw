import { createExpectedValueHandler } from '#/utils/createExpectedValueHandler';

import { lockClip } from '../../useCases/clipEditing/lockClip';
import { toGuardedHandlerExecutionResult } from '../toHandlerExecutionResult';

import { admitsBatchClipEdit } from './admitsBatchClipEdit';
import { readPlannedClip } from './readPlannedClip';

export const handleLockClip = createExpectedValueHandler<'lockClip', boolean>({
    canReportConflict: true,
    label: (action) => (action.payload.locked ? 'Lock clip' : 'Unlock clip'),
    requested: (action) => action.payload.locked,
    expected: (action) => action.payload.expectedLocked,
    read: (action, context) => readPlannedClip(action.payload.clipId, context)?.locked,
    admits: admitsBatchClipEdit,
    withExpected: (action, locked, expectedLocked) => ({
        type: 'lockClip',
        payload: { clipId: action.payload.clipId, locked, expectedLocked },
    }),
    write: (action) =>
        toGuardedHandlerExecutionResult(lockClip(action.payload.clipId, action.payload.locked), {
            guarded: action.payload.expectedLocked !== undefined,
        }),
});
