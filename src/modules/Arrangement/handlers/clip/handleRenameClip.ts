import { createExpectedValueHandler } from '#/utils/createExpectedValueHandler';

import { renameClip } from '../../useCases/clipEditing/renameClip';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { editsClipMintedEarlierInBatch, readPlannedClip, readUnplannedClip } from './readPlannedClip';

export const handleRenameClip = createExpectedValueHandler<'renameClip', string>({
    label: (action) => `Rename clip to "${action.payload.name}"`,
    requested: (action) => action.payload.name,
    expected: (action) => action.payload.expectedName,
    read: (action, context) => readPlannedClip(action.payload.clipId, context)?.name,
    readUnplanned: (action, context) => readUnplannedClip(action.payload.clipId, context)?.name,
    unrecordableTarget: (action, context) => editsClipMintedEarlierInBatch(action.payload.clipId, context),
    withExpected: (action, name, expectedName) => ({
        type: 'renameClip',
        payload: { clipId: action.payload.clipId, name, expectedName },
    }),
    write: (action) => toHandlerExecutionResult(renameClip(action.payload.clipId, action.payload.name)),
});
