import { createHandler } from '#/utils/createHandler';

import { getEnvelope } from '../../stores/gainEnvelopeStore';
import { toggleClipGainEnvelope } from '../../useCases/clipGainEnvelope/toggleClipGainEnvelope';

import { preflightGainEnvelopeClip } from './preflightGainEnvelopeClip';
import { isToggleClipGainEnvelopeSessionEntry } from './validateGainEnvelopeSessionEntry';

const pendingDefaultPointIds = new WeakMap<object, string>();

import { isToggleClipGainEnvelopeSessionEntry } from './isToggleClipGainEnvelopeSessionEntry';

export const handleToggleClipGainEnvelope = createHandler<'toggleClipGainEnvelope'>({
    canReportConflict: true,
    validateSessionEntry: isToggleClipGainEnvelopeSessionEntry,
    execute: (action) => {
        const preflightFailure = preflightGainEnvelopeClip(
            action.payload.clipId,
            action.payload.expectedEnabled !== undefined
        );
        if (preflightFailure) {
            return preflightFailure;
        }
        // `expectedEnabled` is the pre-toggle value the surface read: when the
        // live envelope no longer matches it the flip would land on the wrong
        // side, so it reports the conflict instead of toggling blind.
        const current = getEnvelope(action.payload.clipId);
        if (action.payload.expectedEnabled !== undefined && current?.enabled !== action.payload.expectedEnabled) {
            return { status: 'conflict' };
        }
        const defaultPointId = pendingDefaultPointIds.get(action);
        if (defaultPointId !== undefined) {
            toggleClipGainEnvelope(action.payload.clipId, defaultPointId);
        } else {
            toggleClipGainEnvelope(action.payload.clipId);
        }
        return undefined;
    },
    describe: (action) => {
        const prev = getEnvelope(action.payload.clipId);
        if (prev === undefined) {
            // The toggle created the envelope (use-case ensure); undo removes it
            // only if it still matches the created envelope.
            const defaultPointId = `gep-${crypto.randomUUID().slice(0, 6)}`;
            pendingDefaultPointIds.set(action, defaultPointId);
            const createdEnvelope = {
                clipId: action.payload.clipId,
                enabled: false,
                points: [{ id: defaultPointId, beatOffset: 0, gainDb: 0 }],
            };
            return {
                label: `Toggle the gain envelope of clip ${action.payload.clipId}`,
                inverseAction: {
                    type: 'setClipGainEnvelope',
                    payload: {
                        clipId: action.payload.clipId,
                        envelope: null,
                        expectedEnvelope: createdEnvelope,
                    },
                },
                redoAction: {
                    type: 'setClipGainEnvelope',
                    payload: {
                        clipId: action.payload.clipId,
                        envelope: createdEnvelope,
                        expectedEnvelope: null,
                    },
                },
            };
        }
        return {
            label: `Toggle the gain envelope of clip ${action.payload.clipId}`,
            // The inverse flips back, guarded on the state the forward left so
            // a diverged replay conflicts rather than mis-flips.
            inverseAction: {
                type: 'toggleClipGainEnvelope',
                payload: { clipId: action.payload.clipId, expectedEnabled: !prev.enabled },
            },
            redoAction: {
                type: 'toggleClipGainEnvelope',
                payload: { clipId: action.payload.clipId, expectedEnabled: prev.enabled },
            },
        };
    },
    validateSessionEntry: isToggleClipGainEnvelopeSessionEntry,
    undoable: true,
});
