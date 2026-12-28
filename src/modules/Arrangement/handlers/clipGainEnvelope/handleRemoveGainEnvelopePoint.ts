import { createHandler } from '#/utils/createHandler';
import { valuesEqual } from '#/utils/structuralEquality';

import { getEnvelope } from '../../stores/gainEnvelopeStore';
import { removeGainEnvelopePoint } from '../../useCases/clipGainEnvelope/removeGainEnvelopePoint';

import { preflightGainEnvelopeClip } from './preflightGainEnvelopeClip';
import { isRemoveGainEnvelopePointSessionEntry } from './validateGainEnvelopeSessionEntry';

const pendingReplacementPointIds = new WeakMap<object, string>();

export const handleRemoveGainEnvelopePoint = createHandler<'removeGainEnvelopePoint'>({
    canReportConflict: true,
    validateSessionEntry: isRemoveGainEnvelopePointSessionEntry,
    execute: (action) => {
        const preflightFailure = preflightGainEnvelopeClip(
            action.payload.clipId,
            action.payload.expectedPoint !== undefined
        );
        if (preflightFailure) {
            return preflightFailure;
        }
        const expectedPoint = action.payload.expectedPoint;
        if (expectedPoint !== undefined) {
            const point = getEnvelope(action.payload.clipId)?.points.find(
                (candidate) => candidate.id === expectedPoint.id
            );
            if (!point || !valuesEqual(point, expectedPoint)) {
                return { status: 'conflict' };
            }
        }
        const replacementPointId = pendingReplacementPointIds.get(action);
        if (replacementPointId !== undefined) {
            removeGainEnvelopePoint(action.payload.clipId, action.payload.pointId, replacementPointId);
        } else {
            removeGainEnvelopePoint(action.payload.clipId, action.payload.pointId);
        }
        return undefined;
    },
    describe: (action) => {
        const prev = getEnvelope(action.payload.clipId);
        if (prev === undefined || !prev.points.some((point) => point.id === action.payload.pointId)) {
            return { label: 'Remove gain envelope breakpoint' };
        }
        const remainingPoints = prev.points.filter((point) => point.id !== action.payload.pointId);
        let nextPoints = remainingPoints;
        if (remainingPoints.length === 0) {
            const replacementPointId = `gep-${crypto.randomUUID().slice(0, 6)}`;
            pendingReplacementPointIds.set(action, replacementPointId);
            nextPoints = [{ id: replacementPointId, beatOffset: 0, gainDb: 0 }];
        }
        const expectedEnvelope = { ...prev, points: nextPoints };
        // The removal's "never zero points" rule substitutes a fresh default
        // when the last point goes away, so a re-add inverse would leave that
        // default behind. Restoring the whole prior envelope is exact in every
        // case, including that one.
        return {
            label: 'Remove gain envelope breakpoint',
            inverseAction: {
                type: 'setClipGainEnvelope',
                payload: {
                    clipId: prev.clipId,
                    envelope: prev,
                    expectedEnvelope,
                },
            },
            redoAction: {
                type: 'setClipGainEnvelope',
                payload: {
                    clipId: prev.clipId,
                    envelope: expectedEnvelope,
                    expectedEnvelope: prev,
                },
            },
        };
    },
    undoable: true,
});
