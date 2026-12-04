import { describe, expect, it } from 'vitest';

import {
    fetchDurableOwnedAudioBufferIds,
    setDurableAudioBufferOwnershipProvider,
} from '../durableAudioBufferOwnership';

describe('durable audio buffer ownership port', () => {
    it('throws, naming the registrar, when read before it is filled', () => {
        expect(() => fetchDurableOwnedAudioBufferIds()).toThrow(
            /durable audio buffer ownership is not registered; call initAudioBufferCacheAccess\(\) from #\/app\/initAudioBufferCacheAccess/
        );
    });

    it('answers from the provider once filled, and from a later fill after that', async () => {
        setDurableAudioBufferOwnershipProvider(() => Promise.resolve(['first']));
        await expect(fetchDurableOwnedAudioBufferIds()).resolves.toEqual(['first']);

        setDurableAudioBufferOwnershipProvider(() => Promise.resolve(['second']));
        await expect(fetchDurableOwnedAudioBufferIds()).resolves.toEqual(['second']);
    });
});
