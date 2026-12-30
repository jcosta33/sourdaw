import { audioBufferCache } from '../stores/audioBufferCache';

type SubscribeCachedAudioBufferInput = {
    bufferId: string;
    onCached: () => void;
};

/** Calls back each time PCM for this id enters the runtime cache, so a reader can follow audio that arrives late. */
export function subscribeCachedAudioBuffer({ bufferId, onCached }: SubscribeCachedAudioBufferInput): () => void {
    return audioBufferCache.subscribeWrites((writtenId) => {
        if (writtenId === bufferId) {
            onCached();
        }
    });
}
