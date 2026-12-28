import { type AudioGraphCommandBatch } from '../../models/AudioGraphBackend';

export const staleRemoval = 'The CLAP return changed. Open the Bus input again.';
export const liveClapAuxReturnRemovalAdmissions = new WeakMap<AudioGraphCommandBatch, () => void>();

export function readLiveClapAuxReturnRemovalAdmission(batch: AudioGraphCommandBatch): () => void {
    return (
        liveClapAuxReturnRemovalAdmissions.get(batch) ??
        (() => {
            throw new Error(staleRemoval);
        })
    );
}
