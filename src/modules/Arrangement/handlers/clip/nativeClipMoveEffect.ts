import { requestNativeLiveClipMove } from '#/modules/AudioEngine/useCases';
import { captureProjectRootIdentity, DOC_PREFIX_ROOT, getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { isRecord } from '#/utils/structuralEquality';

import { decodeTrackSnapshot } from '../../stores/trackSnapshotDecode';

type NativeClipMoveEffectInput = Readonly<{
    clipId: string;
    sourceTrackId: string;
    targetTrackId: string;
    expectedStartBeat: number;
    expectedEndBeat: number;
}>;

export function nativeClipMoveEffect(input: NativeClipMoveEffectInput): () => void {
    const { clipId, sourceTrackId, targetTrackId, expectedStartBeat, expectedEndBeat } = input;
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
            readCommittedPlacement: () => {
                if (!ownsProject()) {
                    return null;
                }
                const snapshot = getCrdtDoc(DOC_PREFIX_ROOT)?.tracks;
                if (!isRecord(snapshot) || !Array.isArray(snapshot.tracks)) {
                    return null;
                }
                const rows: unknown[] = snapshot.tracks;
                const row = rows.find((track) => isRecord(track) && track.id === targetTrackId);
                const target = decodeTrackSnapshot(row);
                if (
                    !target ||
                    target.kind !== 'audio' ||
                    target.disabled ||
                    target.frozen ||
                    target.freezeState.status !== 'unfrozen'
                ) {
                    return null;
                }
                const clip = target.clips.find((candidate) => candidate.id === clipId);
                return clip ? { clip, orderedClipIds: target.clips.map((candidate) => candidate.id) } : null;
            },
        });
}
