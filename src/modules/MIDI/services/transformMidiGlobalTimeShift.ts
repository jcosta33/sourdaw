import { midiGlobalTimeEvents } from './midiGlobalTimeEvents';

import type { MidiGlobalTimeCommand, MidiGlobalTimeState, TransformCommandResult } from './midiGlobalTimeStateTypes';

export function transformMidiGlobalTimeShift(
    state: MidiGlobalTimeState,
    command: Extract<MidiGlobalTimeCommand, { type: 'shift' }>
): TransformCommandResult {
    if (!Number.isFinite(command.atBeat) || !Number.isFinite(command.beatDelta)) {
        return { status: 'rejected', state };
    }
    if (command.beatDelta === 0) {
        return { status: 'ready', hasChanges: false, state };
    }

    const clipsById = new Map(command.clips.map((clip) => [clip.clipId, clip]));
    const notes = midiGlobalTimeEvents.transformEventMap({
        eventsByClipId: state.notesByClipId,
        clipsById,
        atBeat: command.atBeat,
        beatDelta: command.beatDelta,
        readBeat: (note) => note.startBeat,
        withBeat: (note, startBeat) => ({ ...note, startBeat }),
    });
    if (notes.status === 'rejected') {
        return { status: 'rejected', state };
    }

    const ccs = midiGlobalTimeEvents.transformEventMap({
        eventsByClipId: state.ccByClipId,
        clipsById,
        atBeat: command.atBeat,
        beatDelta: command.beatDelta,
        readBeat: (event) => event.beat,
        withBeat: (event, beat) => ({ ...event, beat }),
    });
    if (ccs.status === 'rejected') {
        return { status: 'rejected', state };
    }

    const pitchBends = midiGlobalTimeEvents.transformEventMap({
        eventsByClipId: state.pitchBendByClipId,
        clipsById,
        atBeat: command.atBeat,
        beatDelta: command.beatDelta,
        readBeat: (event) => event.beat,
        withBeat: (event, beat) => ({ ...event, beat }),
    });
    if (pitchBends.status === 'rejected') {
        return { status: 'rejected', state };
    }

    const hasChanges = notes.hasChanges || ccs.hasChanges || pitchBends.hasChanges;
    if (!hasChanges) {
        return { status: 'ready', hasChanges: false, state };
    }

    return {
        status: 'ready',
        hasChanges: true,
        state: {
            ...state,
            notesByClipId: notes.eventsByClipId,
            ccByClipId: ccs.eventsByClipId,
            pitchBendByClipId: pitchBends.eventsByClipId,
        },
    };
}
