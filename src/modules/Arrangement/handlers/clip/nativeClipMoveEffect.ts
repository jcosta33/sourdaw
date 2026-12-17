import { requestNativeLiveClipMove } from '#/modules/AudioEngine/useCases';
import { captureProjectRootIdentity, DOC_PREFIX_ROOT, getCrdtDoc } from '#/modules/CrdtDocument/useCases';

import { isRecord } from '#/utils/structuralEquality';

import { decodeTrackSnapshot } from '../../stores/trackStore';

export function nativeClipMoveEffect(
    clipId: string,
    sourceTrackId: string,
    targetTrackId: string,
    expectedStartBeat: number,
    expectedEndBeat: number
): () => void {
    const root = captureProjectRootIdentity();
    const ownsProject = () => captureProjectRootIdentity() === root;
    return () =>
        requestNativeLiveClipMove({
            clipId,
            sourceTrackId,
            targetTrackId,
            expectedStartBeat,
            expectedEndBeat,
            ownsProject,
            readCommittedClip: () => {
                if (!ownsProject()) return null;
                const snapshot = getCrdtDoc(DOC_PREFIX_ROOT)?.tracks;
                if (!isRecord(snapshot) || !Array.isArray(snapshot.tracks)) return null;
                const row = snapshot.tracks.find((track: unknown) => isRecord(track) && track.id === targetTrackId);
                const target = decodeTrackSnapshot(row);
                if (
                    !target ||
                    target.kind !== 'audio' ||
                    target.disabled ||
                    target.frozen ||
                    target.freezeState.status !== 'unfrozen'
                )
                    return null;
                return target.clips.find((clip) => clip.id === clipId) ?? null;
            },
        });
}
