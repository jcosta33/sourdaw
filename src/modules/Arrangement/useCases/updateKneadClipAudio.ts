import { updateClipInStoreIf } from '../stores/updateClipInStore';

type AudioUpdate =
    | {
          kind: 'render';
          expectedFileId: string | undefined;
          expectedAudioBufferId: string | undefined;
          /** `undefined` leaves the clip's file id as it is. */
          fileId: string | undefined;
          audioBufferId: string;
      }
    | { kind: 'restore'; fileId: string | null; audioBufferId: string | null | undefined };

/** `null` removes the file id rather than storing an empty one. */
function withFileId<T extends { fileId?: string }>(clip: T, fileId: string | null) {
    if (fileId === null) {
        const { fileId: _previous, ...withoutFile } = clip;
        return withoutFile;
    }
    return { ...clip, fileId };
}

/** Update only an eligible audio clip's source pointers for a Knead operation. */
export function updateKneadClipAudio(clipId: string, update: AudioUpdate): boolean {
    return updateClipInStoreIf(clipId, (clip) => {
        if (clip.type !== 'audio') {
            return null;
        }
        if (update.kind === 'render') {
            if (clip.fileId !== update.expectedFileId || clip.audioBufferId !== update.expectedAudioBufferId) {
                return null;
            }
            if (update.fileId === undefined) {
                return { ...clip, audioBufferId: update.audioBufferId };
            }
            return { ...clip, fileId: update.fileId, audioBufferId: update.audioBufferId };
        }
        const restored = withFileId(clip, update.fileId);
        if (update.audioBufferId === null) {
            const { audioBufferId: _previous, ...withoutBuffer } = restored;
            return withoutBuffer;
        }
        if (update.audioBufferId === undefined) {
            return restored;
        }
        return { ...restored, audioBufferId: update.audioBufferId };
    });
}
