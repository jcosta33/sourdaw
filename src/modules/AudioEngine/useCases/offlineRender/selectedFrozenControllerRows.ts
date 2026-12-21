import { selectedMidiWindows } from './selectedMidiWindows';

import type { ResolvedClip } from './resolveTrackClipsWithComping';

export function selectedFrozenControllerRows(clip: ResolvedClip, regionStartBeat: number) {
    const projected = selectedMidiWindows(clip).flatMap(({ value }) => [
        ...value.controlChanges.map((row) => ({ ...row, closesClip: false })),
        ...value.closingControlChanges.map((row) => ({ ...row, closesClip: true })),
    ]);
    const admitted = projected.filter((row) => {
        if (row.closesClip) {
            return row.beat > regionStartBeat && row.beat <= clip.endBeat;
        }
        return row.beat >= regionStartBeat && row.beat < clip.endBeat;
    });
    return admitted.sort((left, right) => left.beat - right.beat);
}
