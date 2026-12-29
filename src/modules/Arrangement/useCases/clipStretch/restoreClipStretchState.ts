import { type ClipStretchStateSnapshot } from '../../events/arrangementClipAppActions';
import { type Clip } from '../../models/Track';
import { updateClip } from '../../repositories/track/updateClip';

import { STRETCH_LOOP_STATE_KEYS, type StretchSnapshotFields } from './planStretchLoopFields';
import { stretchLoopFieldsForRestore } from './stretchLoopFieldsForRestore';

type RestoreClipStretchStateInput = {
    clipId: string;
    expected: ClipStretchStateSnapshot;
    replacement: ClipStretchStateSnapshot;
};

type StretchFieldKey = (typeof STRETCH_LOOP_STATE_KEYS)[number];

function writeRestoredField(clip: Clip, key: StretchFieldKey, value: number | null | undefined): void {
    if (value === undefined) {
        return;
    }
    if (key === 'loopLength' || key === 'loopOriginBeat') {
        if (value !== null) {
            clip[key] = value;
        }
        return;
    }
    if (value === null) {
        delete clip[key];
        return;
    }
    clip[key] = value;
}

export function restoreClipStretchState({ clipId, expected, replacement }: RestoreClipStretchStateInput): boolean {
    return updateClip(clipId, (clip) => {
        const updatedClip = {
            ...clip,
            startBeat: replacement.startBeat,
            endBeat: replacement.endBeat,
        };
        const restoredFields = stretchLoopFieldsForRestore(clip, expected, replacement);
        for (const key of STRETCH_LOOP_STATE_KEYS) {
            writeRestoredField(updatedClip, key, restoredFields[key]);
        }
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
