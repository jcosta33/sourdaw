import { createHandler } from '#/utils/createHandler';

import { planEndTrim } from '../../useCases/clipEditing/planEndTrim';
import { readEndTrimLoopLengthWrite } from '../../useCases/clipEditing/readEndTrimLoopLengthWrite';
import { trimClipEnd } from '../../useCases/clipEditing/trimClipEnd';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { admitsBatchClipEdit } from './admitsBatchClipEdit';
import { readPlannedClip } from './readPlannedClip';

export const handleTrimClipEnd = createHandler<'trimClipEnd'>({
    canReapplyAfterDivergence: (alpha) => alpha.payload.expectedEndBeat !== undefined,
    validate: (alpha, context) =>
        admitsBatchClipEdit(alpha, alpha.payload.expectedEndBeat !== undefined, context) &&
        (alpha.payload.expectedEndBeat === undefined ||
            readPlannedClip(alpha.payload.clipId, context)?.endBeat === alpha.payload.expectedEndBeat),
    execute: (alpha) => {
        if (
            alpha.payload.expectedEndBeat !== undefined &&
            readPlannedClip(alpha.payload.clipId)?.endBeat !== alpha.payload.expectedEndBeat
        ) {
            return { status: 'conflict' };
        }
        return toHandlerExecutionResult(
            trimClipEnd(alpha.payload.clipId, alpha.payload.newEndBeat, readEndTrimLoopLengthWrite(alpha.payload))
        );
    },
    describe: (alpha, context) => {
        const label = 'Trim clip end';
        try {
            const clip = readPlannedClip(alpha.payload.clipId, context);
            if (!clip) {
                return { label, inverseAction: null };
            }
            const planned = planEndTrim(clip, alpha.payload.newEndBeat, readEndTrimLoopLengthWrite(alpha.payload));
            const writtenEndBeat = planned?.endBeat ?? clip.endBeat;
            const inversePayload = { clipId: clip.id, newEndBeat: clip.endBeat, expectedEndBeat: writtenEndBeat };
            const redoPayload = {
                clipId: clip.id,
                newEndBeat: alpha.payload.newEndBeat,
                expectedEndBeat: clip.endBeat,
            };
            // Both directions carry the length only when this trim writes one.
            const writesLength = planned !== null && !Object.is(planned.loopLength, clip.loopLength);
            return {
                label,
                inverseAction: {
                    type: 'trimClipEnd',
                    payload: writesLength ? { ...inversePayload, loopLength: clip.loopLength ?? null } : inversePayload,
                },
                redoAction: {
                    type: 'trimClipEnd',
                    payload: writesLength ? { ...redoPayload, loopLength: planned.loopLength ?? null } : redoPayload,
                },
            };
        } catch {
            return { label, inverseAction: null };
        }
    },
    undoable: true,
});
