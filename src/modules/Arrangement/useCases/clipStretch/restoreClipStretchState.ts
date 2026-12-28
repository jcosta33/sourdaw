import { type ClipStretchStateSnapshot } from '../../events/arrangementClipAppActions';
import { updateClip } from '../../repositories/track/updateClip';

import { stretchLoopFieldsForRestore } from './stretchLoopFieldsForRestore';

type RestoreClipStretchStateInput = {
    clipId: string;
    expected: ClipStretchStateSnapshot;
    replacement: ClipStretchStateSnapshot;
};

export function restoreClipStretchState({ clipId, expected, replacement }: RestoreClipStretchStateInput): boolean {
    return updateClip(clipId, (clip) => {
        const updatedClip = {
            ...clip,
            ...stretchLoopFieldsForRestore(clip, expected, replacement),
            startBeat: replacement.startBeat,
            endBeat: replacement.endBeat,
        };
        if (replacement.mode.present) {
            updatedClip.stretchMode = replacement.mode.value;
        } else {
            delete updatedClip.stretchMode;
        }
        if (replacement.ratio.present) {
            updatedClip.stretchRatio = replacement.ratio.value;
        } else {
            delete updatedClip.stretchRatio;
        }
        return updatedClip;
    });
}
