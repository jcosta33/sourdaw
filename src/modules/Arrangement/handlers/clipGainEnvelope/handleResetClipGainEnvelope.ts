import { createHandler } from '#/utils/createHandler';

import { getEnvelope } from '../../stores/gainEnvelopeStore';
import { resetClipGainEnvelope } from '../../useCases/clipGainEnvelope/resetClipGainEnvelope';
import { isMidiClip } from '../isMidiClip';

import { isResetClipGainEnvelopeSessionEntry } from './validateGainEnvelopeSessionEntry';

const pendingDefaultPointIds = new WeakMap<object, string>();

export const handleResetClipGainEnvelope = createHandler<'resetClipGainEnvelope'>({
    validateSessionEntry: isResetClipGainEnvelopeSessionEntry,
    execute: (action) => {
        if (isMidiClip(action.payload.clipId)) {
            return { status: 'no-write' };
        }
        const defaultPointId = pendingDefaultPointIds.get(action);
        if (defaultPointId !== undefined) {
            resetClipGainEnvelope(action.payload.clipId, defaultPointId);
        } else {
            resetClipGainEnvelope(action.payload.clipId);
        }
        return undefined;
    },
    describe: (action) => {
        const prev = getEnvelope(action.payload.clipId);
        const defaultPointId = `gep-${crypto.randomUUID().slice(0, 6)}`;
        pendingDefaultPointIds.set(action, defaultPointId);
        const expectedEnvelope = {
            clipId: action.payload.clipId,
            enabled: true,
            points: [{ id: defaultPointId, beatOffset: 0, gainDb: 0 }],
        };
        return {
            label: `Reset the gain envelope of clip ${action.payload.clipId}`,
            // The reset replaces points and enabled wholesale; restoring the
            // prior envelope (or removing the created one when the clip had
            // none) is the only exact inverse.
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
    },
    undoable: true,
});
