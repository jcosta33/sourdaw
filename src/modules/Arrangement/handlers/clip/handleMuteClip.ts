import { createExpectedValueHandler } from '#/utils/createExpectedValueHandler';
import { createExpectedValueSessionEntryValidator } from '#/utils/createExpectedValueSessionEntryValidator';

import { muteClip } from '../../useCases/clipEditing/muteClip';
import { toGuardedHandlerExecutionResult } from '../toHandlerExecutionResult';

import { admitsBatchClipEdit } from './admitsBatchClipEdit';
import { readPlannedClip } from './readPlannedClip';

export const handleMuteClip = createExpectedValueHandler<'muteClip', boolean>({
    canReportConflict: true,
    label: (action) => (action.payload.muted ? 'Mute clip' : 'Unmute clip'),
    requested: (action) => action.payload.muted,
    expected: (action) => action.payload.expectedMuted,
    read: (action, context) => readPlannedClip(action.payload.clipId, context)?.muted,
    admits: admitsBatchClipEdit,
    withExpected: (action, muted, expectedMuted) => ({
        type: 'muteClip',
        payload: { clipId: action.payload.clipId, muted, expectedMuted },
    }),
    write: (action) =>
        toGuardedHandlerExecutionResult(muteClip(action.payload.clipId, action.payload.muted), {
            guarded: action.payload.expectedMuted !== undefined,
        }),
    validateSessionEntry: createExpectedValueSessionEntryValidator({
        readLeg: (action) => {
            if (action === null || action === undefined || action.type !== 'muteClip') {
                return null;
            }
            const { clipId, muted, expectedMuted } = action.payload;
            return { target: clipId, value: muted, expected: expectedMuted };
        },
    }),
});
