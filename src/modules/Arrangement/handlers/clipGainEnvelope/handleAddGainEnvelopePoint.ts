import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { getEnvelope } from '../../stores/gainEnvelopeStore';
import { addGainEnvelopePoint } from '../../useCases/clipGainEnvelope/addGainEnvelopePoint';
import { isMidiClip } from '../isMidiClip';

import { isAddGainEnvelopePointSessionEntry } from './validateGainEnvelopeSessionEntry';

type AddGainEnvelopePointAction = Extract<AppAction, { type: 'addGainEnvelopePoint' }>;

const pendingDefaultPointIds = new WeakMap<object, string>();

// Mirror of handleAddMarker's ensureMarkerId: the inverse needs the new
// point's id before execute runs, so describe mints it onto the payload and
// execute reuses it (describe always runs before execute).
function ensurePointId(action: AddGainEnvelopePointAction): string {
    if (action.payload.pointId) {
        return action.payload.pointId;
    }
    const pointId = `gep-${crypto.randomUUID().slice(0, 6)}`;
    action.payload.pointId = pointId;
    return pointId;
}

type GainEnvelopePoint = { readonly id: string; readonly beatOffset: number; readonly gainDb: number };

function insertGainEnvelopePoint(
    points: readonly GainEnvelopePoint[],
    addedPoint: GainEnvelopePoint,
    rawBeatOffset: number
): GainEnvelopePoint[] {
    const idx = points.findIndex((point) => point.beatOffset > rawBeatOffset);
    if (idx === -1) {
        return [...points, addedPoint];
    }
    return [...points.slice(0, idx), addedPoint, ...points.slice(idx)];
}

export const handleAddGainEnvelopePoint = createHandler<'addGainEnvelopePoint'>({
    validateSessionEntry: isAddGainEnvelopePointSessionEntry,
    execute: (action) => {
        if (isMidiClip(action.payload.clipId)) {
            return { status: 'no-write' };
        }
        const defaultPointId = pendingDefaultPointIds.get(action);
        const pointId = ensurePointId(action);
        addGainEnvelopePoint(
            action.payload.clipId,
            action.payload.beatOffset,
            action.payload.gainDb,
            defaultPointId !== undefined ? { pointId, defaultPointId } : pointId
        );
        return undefined;
    },
    describe: (action) => {
        const pointId = ensurePointId(action);
        const prev = getEnvelope(action.payload.clipId);
        const addedPoint = {
            id: pointId,
            beatOffset: Math.max(0, action.payload.beatOffset),
            gainDb: Math.max(-60, Math.min(12, action.payload.gainDb)),
        };
        // A point-level removal is the faithful inverse only when the prior
        // envelope survives the removal as itself: with no prior envelope the
        // add created one, and an empty prior points array means the removal
        // would fire the "never zero points" substitution — both need the
        // whole-envelope restore instead.
        if (prev === undefined || prev.points.length === 0) {
            let basePoints = prev?.points ?? [];
            if (prev === undefined) {
                const defaultPointId = `gep-${crypto.randomUUID().slice(0, 6)}`;
                pendingDefaultPointIds.set(action, defaultPointId);
                basePoints = [{ id: defaultPointId, beatOffset: 0, gainDb: 0 }];
            }
            const nextPoints = insertGainEnvelopePoint(basePoints, addedPoint, action.payload.beatOffset);
            const expectedEnvelope = {
                clipId: action.payload.clipId,
                enabled: prev?.enabled ?? true,
                points: nextPoints,
            };
            return {
                label: 'Add gain envelope breakpoint',
                inverseAction: {
                    type: 'setClipGainEnvelope',
                    payload: {
                        clipId: action.payload.clipId,
                        envelope: prev ?? null,
                        expectedEnvelope,
                    },
                },
                redoAction: {
                    type: 'setClipGainEnvelope',
                    payload: {
                        clipId: action.payload.clipId,
                        envelope: expectedEnvelope,
                        expectedEnvelope: prev ?? null,
                    },
                },
            };
        }
        const nextPoints = insertGainEnvelopePoint(prev.points, addedPoint, action.payload.beatOffset);
        return {
            label: 'Add gain envelope breakpoint',
            inverseAction: {
                type: 'removeGainEnvelopePoint',
                payload: {
                    clipId: action.payload.clipId,
                    pointId,
                    expectedPoint: addedPoint,
                },
            },
            redoAction: {
                type: 'setClipGainEnvelope',
                payload: {
                    clipId: action.payload.clipId,
                    envelope: { ...prev, points: nextPoints },
                    expectedEnvelope: prev,
                },
            },
        };
    },
    undoable: true,
});
