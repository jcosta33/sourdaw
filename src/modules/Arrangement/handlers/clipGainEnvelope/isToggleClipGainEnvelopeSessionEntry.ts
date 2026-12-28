import { type HandlerSessionActionEntry } from '#/utils/handlerContract';

/**
 * A toggle either created an absent envelope (undone by clearing the envelope with
 * `setClipGainEnvelope`) or flipped an existing one (undone by a guarded toggle back to the
 * post-flip state). `describe` never records a redo leg and never omits an inverse leg.
 */
export function isToggleClipGainEnvelopeSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'toggleClipGainEnvelope' || inverseAction === null || redoAction !== undefined) {
        return false;
    }
    const clipId = action.payload.clipId;
    if (inverseAction.type === 'setClipGainEnvelope') {
        return inverseAction.payload.clipId === clipId && inverseAction.payload.envelope === null;
    }
    if (inverseAction.type === 'toggleClipGainEnvelope') {
        return inverseAction.payload.clipId === clipId && typeof inverseAction.payload.expectedEnabled === 'boolean';
    }
    return false;
}
