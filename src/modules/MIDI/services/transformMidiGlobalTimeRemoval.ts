import type { MidiGlobalTimeCommand, MidiGlobalTimeState, TransformCommandResult } from './midiGlobalTimeStateTypes';

export function transformMidiGlobalTimeRemoval(
    state: MidiGlobalTimeState,
    command: Extract<MidiGlobalTimeCommand, { type: 'remove-clips' }>
): TransformCommandResult {
    const clipIds = new Set(command.clipIds);
    let hasMatch = false;
    for (const clipId of clipIds) {
        if (
            Object.hasOwn(state.notesByClipId, clipId) ||
            Object.hasOwn(state.ccByClipId, clipId) ||
            Object.hasOwn(state.pitchBendByClipId, clipId)
        ) {
            hasMatch = true;
            break;
        }
    }
    if (!hasMatch) {
        return { status: 'ready', hasChanges: false, state };
    }

    const notesByClipId = Object.assign({}, state.notesByClipId);
    const ccByClipId = Object.assign({}, state.ccByClipId);
    const pitchBendByClipId = Object.assign({}, state.pitchBendByClipId);
    for (const clipId of clipIds) {
        delete notesByClipId[clipId];
        delete ccByClipId[clipId];
        delete pitchBendByClipId[clipId];
    }

    return {
        status: 'ready',
        hasChanges: true,
        state: { ...state, notesByClipId, ccByClipId, pitchBendByClipId },
    };
}
