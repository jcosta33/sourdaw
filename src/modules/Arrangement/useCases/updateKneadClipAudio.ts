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
    | {
          kind: 'restore';
          fileId: string | null;
          audioBufferId: string | null | undefined;
          assetHash: string | null | undefined;
      };

/** `null` removes the file id rather than storing an empty one. */
function withFileId<ClipLike extends { fileId?: string }>(clip: ClipLike, fileId: string | null) {
    if (fileId === null) {
        const { fileId: _previous, ...withoutFile } = clip;
        return withoutFile;
    }
    return { ...clip, fileId };
}

function withoutAssetHash<ClipLike extends { assetHash?: string }>(clip: ClipLike) {
    const { assetHash: _previous, ...unhashed } = clip;
    return unhashed;
}

/** `null` removes the hash; absent leaves the clip's own. */
function withAssetHash<ClipLike extends { assetHash?: string }>(clip: ClipLike, assetHash: string | null | undefined) {
    if (assetHash === undefined) {
        return clip;
    }
    if (assetHash === null) {
        return withoutAssetHash(clip);
    }
    return { ...clip, assetHash };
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
            // The hash names the original bytes, and a collaboration peer would resolve it for the render.
            const unhashed = withoutAssetHash(clip);
            if (update.fileId === undefined) {
                return { ...unhashed, audioBufferId: update.audioBufferId };
            }
            return { ...unhashed, fileId: update.fileId, audioBufferId: update.audioBufferId };
        }
        const restored = withAssetHash(withFileId(clip, update.fileId), update.assetHash);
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
