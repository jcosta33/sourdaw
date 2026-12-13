import { updateClipInStoreIf } from '../stores/updateClipInStoreIf';

type AudioUpdate =
    | {
          kind: 'render';
          expectedFileId: string;
          expectedAudioBufferId: string | undefined;
          fileId: string;
          audioBufferId: string;
      }
    | { kind: 'restore'; fileId: string; audioBufferId: string | null | undefined };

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
            return { ...clip, fileId: update.fileId, audioBufferId: update.audioBufferId };
        }
        if (update.audioBufferId === null) {
            const { audioBufferId: _previous, ...withoutBuffer } = clip;
            return { ...withoutBuffer, fileId: update.fileId };
        }
        if (update.audioBufferId === undefined) {
            return { ...clip, fileId: update.fileId };
        }
        return { ...clip, fileId: update.fileId, audioBufferId: update.audioBufferId };
    });
}
