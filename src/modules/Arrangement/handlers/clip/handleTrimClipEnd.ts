import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { planEndTrim } from '../../useCases/clipEditing/planEndTrim';
import { readEndTrimLoopChange } from '../../useCases/clipEditing/readEndTrimLoopChange';
import { type ClipEndTrimLoopWrite, readEndTrimLoopWrite } from '../../useCases/clipEditing/readEndTrimLoopWrite';
import { trimClipEnd } from '../../useCases/clipEditing/trimClipEnd';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { admitsBatchClipEdit } from './admitsBatchClipEdit';
import { isTrimClipEndSessionEntry } from './isTrimClipEndSessionEntry';
import { readPlannedClip } from './readPlannedClip';

type TrimClipEndPayload = Extract<AppAction, { type: 'trimClipEnd' }>['payload'];

/**
 * A legacy trim recorded before redo carried neither the guarded end nor a
 * loop capture. Its recorded replay must not be mistaken for a fresh trim,
 * which stores the length the clip played (#8996).
 */
function readTrimEndLoopWrite(
    payload: TrimClipEndPayload,
    context: HandlerValidationContext | undefined
): ClipEndTrimLoopWrite {
    const recorded = context?.replaysRecordedHistory === true || context?.recordedRedo !== undefined;
    if (recorded && payload.expectedEndBeat === undefined && payload.loopChange === undefined) {
        return 'unchanged';
    }
    return readEndTrimLoopWrite(payload);
}

export const handleTrimClipEnd = createHandler<'trimClipEnd'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (alpha) => alpha.payload.expectedEndBeat !== undefined,
    validate: (alpha, context) =>
        admitsBatchClipEdit(alpha, alpha.payload.expectedEndBeat !== undefined, context) &&
        (alpha.payload.expectedEndBeat === undefined ||
            readPlannedClip(alpha.payload.clipId, context)?.endBeat === alpha.payload.expectedEndBeat),
    execute: (alpha, context) => {
        if (
            alpha.payload.expectedEndBeat !== undefined &&
            readPlannedClip(alpha.payload.clipId)?.endBeat !== alpha.payload.expectedEndBeat
        ) {
            return { status: 'conflict' };
        }
        const loopWrite = readTrimEndLoopWrite(alpha.payload, context);
        if (loopWrite !== 'played' && loopWrite !== 'unchanged') {
            const clip = readPlannedClip(alpha.payload.clipId);
            if (!clip || planEndTrim(clip, alpha.payload.newEndBeat, loopWrite) === null) {
                return { status: 'conflict' };
            }
        }
        const didWrite = trimClipEnd(alpha.payload.clipId, alpha.payload.newEndBeat, loopWrite);
        if (!didWrite && alpha.payload.expectedEndBeat !== undefined) {
            return { status: 'conflict' };
        }
        return toHandlerExecutionResult(didWrite);
    },
    describe: (alpha, context) => {
        const label = 'Trim clip end';
        try {
            const clip = readPlannedClip(alpha.payload.clipId, context);
            if (!clip) {
                return { label, inverseAction: null };
            }
            const planned = planEndTrim(clip, alpha.payload.newEndBeat, readEndTrimLoopWrite(alpha.payload));
            const writtenEndBeat = planned?.endBeat ?? clip.endBeat;
            const inversePayload = { clipId: clip.id, newEndBeat: clip.endBeat, expectedEndBeat: writtenEndBeat };
            const redoPayload = {
                clipId: clip.id,
                newEndBeat: alpha.payload.newEndBeat,
                expectedEndBeat: clip.endBeat,
            };
            // Both directions carry the loop fields only when this trim writes one.
            const change = planned ? readEndTrimLoopChange(clip, planned) : undefined;
            const inverseLoopEntry = change ? { loopChange: { from: change.after, to: change.before } } : {};
            const redoLoopEntry = change ? { loopChange: { from: change.before, to: change.after } } : {};
            return {
                label,
                inverseAction: { type: 'trimClipEnd', payload: { ...inversePayload, ...inverseLoopEntry } },
                redoAction: { type: 'trimClipEnd', payload: { ...redoPayload, ...redoLoopEntry } },
            };
        } catch {
            return { label, inverseAction: null };
        }
    },
    validateSessionEntry: isTrimClipEndSessionEntry,
    undoable: true,
    validateSessionEntry: isTrimClipEndSessionEntry,
});
