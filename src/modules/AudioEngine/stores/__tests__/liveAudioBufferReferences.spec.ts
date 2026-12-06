import { describe, expect, it } from 'vitest';

import {
    readHistoryAudioBufferReferences,
    readLiveAudioBufferReferences,
    setHistoryAudioBufferReferenceReader,
    setLiveAudioBufferReferenceReader,
} from '../liveAudioBufferReferences';

describe('audio buffer reference ports', () => {
    it('throws, naming the registrar, when the live reader is read before it is filled', () => {
        expect(() => readLiveAudioBufferReferences()).toThrow(
            /live audio buffer references are not registered; call initAudioBufferCacheAccess\(\) from #\/app\/initAudioBufferCacheAccess/
        );
    });

    it('throws, naming the registrar, when the history reader is read before it is filled', () => {
        expect(() => readHistoryAudioBufferReferences()).toThrow(
            /history audio buffer references are not registered; call initAudioBufferCacheAccess\(\) from #\/app\/initAudioBufferCacheAccess/
        );
    });

    it('answers each reader from its own fill, and from a later fill after that', () => {
        setLiveAudioBufferReferenceReader(() => ['live-a', 'live-a', 'live-b']);
        setHistoryAudioBufferReferenceReader(() => ['history-a']);

        expect(readLiveAudioBufferReferences()).toEqual(new Set(['live-a', 'live-b']));
        expect(readHistoryAudioBufferReferences()).toEqual(new Set(['history-a']));

        setLiveAudioBufferReferenceReader(() => ['live-c']);
        expect(readLiveAudioBufferReferences()).toEqual(new Set(['live-c']));
        expect(readHistoryAudioBufferReferences()).toEqual(new Set(['history-a']));
    });
});
