import { frozenMidiTakeRepeats, projectFrozenMidiTakeWindow } from '#/modules/MIDI/stores';

import { type ResolvedClip } from './resolveTrackClipsWithComping';

export function selectedMidiWindows(clip: ResolvedClip) {
    const source = clip.midiTakeSource;
    if (!source) {
        return [];
    }
    const windows: {
        passStart: number;
        passHead: number;
        passEnd: number;
        value: NonNullable<ReturnType<typeof projectFrozenMidiTakeWindow>>;
    }[] = [];
    for (const repeat of frozenMidiTakeRepeats(source, clip, clip.startBeat, clip.endBeat)) {
        const value = projectFrozenMidiTakeWindow({
            source,
            fragment: clip,
            recordingPassIndex: clip.midiTakeRecordingPassIndex,
            absoluteOccurrenceIndex: repeat.absoluteOccurrenceIndex,
            fromBeat: clip.startBeat,
            toBeat: clip.endBeat,
        });
        if (!value) {
            throw new Error('Invalid frozen MIDI take window');
        }
        windows.push({
            passStart: repeat.startBeat,
            passHead: repeat.passHeadBeat,
            passEnd: Math.min(repeat.endBeat, clip.endBeat),
            value,
        });
    }
    return windows;
}
