/**
 * Drops the clip fields that view controls write with no undo entry: `isInlineEditing`
 * toggles whether the in-place MIDI editor is open on a clip. It is persisted on `Clip`
 * with the project, not authored clip content, so a guard that asks whether a clip was
 * edited leaves it out.
 */
export function withoutClipViewFields<TClip extends { isInlineEditing?: unknown }>(
    clip: TClip
): Omit<TClip, 'isInlineEditing'> {
    const { isInlineEditing: _isInlineEditing, ...edited } = clip;
    return edited;
}
