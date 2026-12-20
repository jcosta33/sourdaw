import { type ResolvedClip } from './resolveTrackClipsWithComping';
import { selectedMidiWindows } from './selectedMidiWindows';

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
