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

export function selectedFrozenControllerRows(clip: ResolvedClip, regionStartBeat: number) {
    const projected = selectedMidiWindows(clip).flatMap(({ value }) => [
        ...value.controlChanges.map((row) => ({ ...row, closesClip: false })),
        ...value.closingControlChanges.map((row) => ({ ...row, closesClip: true })),
    ]);
    const admitted = projected.filter((row) =>
        row.closesClip
            ? row.beat > regionStartBeat && row.beat <= clip.endBeat
            : row.beat >= regionStartBeat && row.beat < clip.endBeat
    );
    return admitted.sort((left, right) => left.beat - right.beat);
}
