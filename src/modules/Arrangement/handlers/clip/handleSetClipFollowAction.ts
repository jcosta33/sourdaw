import { createExpectedValueHandler } from '#/utils/createExpectedValueHandler';
import { createExpectedValueSessionEntryValidator } from '#/utils/createExpectedValueSessionEntryValidator';

import { type FollowAction } from '../../models/Track';
import { is_follow_action } from '../../stores/trackValueValidation';
import { setClipFollowAction } from '../../useCases/clipEditing/setClipFollowAction';
import { toGuardedHandlerExecutionResult } from '../toHandlerExecutionResult';

import { admitsBatchClipEdit } from './admitsBatchClipEdit';
import { readPlannedClip } from './readPlannedClip';

function isFollowActionOrNull(value: unknown): value is FollowAction | null {
    return value === null || is_follow_action(value);
}

export const handleSetClipFollowAction = createExpectedValueHandler<'setClipFollowAction', FollowAction | null>({
    canReportConflict: true,
    label: (action) => (action.payload.followAction === null ? 'Clear clip follow action' : 'Set clip follow action'),
    requested: (action) => action.payload.followAction,
    expected: (action) => action.payload.expectedFollowAction,
    read: (action, context) => {
        const clip = readPlannedClip(action.payload.clipId, context);
        return clip ? (clip.followAction ?? null) : undefined;
    },
    admits: admitsBatchClipEdit,
    withExpected: (action, followAction, expectedFollowAction) => ({
        type: 'setClipFollowAction',
        payload: { clipId: action.payload.clipId, followAction, expectedFollowAction },
    }),
    write: (action) =>
        toGuardedHandlerExecutionResult(setClipFollowAction(action.payload.clipId, action.payload.followAction), {
            guarded: action.payload.expectedFollowAction !== undefined,
        }),
    validateSessionEntry: createExpectedValueSessionEntryValidator({
        readLeg: (action) => {
            if (action === null || action === undefined || action.type !== 'setClipFollowAction') {
                return null;
            }
            const { clipId, followAction, expectedFollowAction } = action.payload;
            if (
                typeof clipId !== 'string' ||
                clipId.length === 0 ||
                !isFollowActionOrNull(followAction) ||
                (expectedFollowAction !== undefined && !isFollowActionOrNull(expectedFollowAction))
            ) {
                return null;
            }
            return { target: clipId, value: followAction, expected: expectedFollowAction };
        },
    }),
});
