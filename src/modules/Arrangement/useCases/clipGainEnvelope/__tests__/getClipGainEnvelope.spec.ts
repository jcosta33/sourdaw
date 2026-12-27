import { describe, it, expect, beforeEach } from 'vitest';

import { __resetGainEnvelopesForTest, gainEnvelopeStore, setEnvelope } from '../../../stores/gainEnvelopeStore';
import { ensureClipGainEnvelope } from '../ensureClipGainEnvelope';
import { getClipGainEnvelope } from '../getClipGainEnvelope';

describe('getClipGainEnvelope', () => {
    beforeEach(() => {
        __resetGainEnvelopesForTest();
    });

    it('returns a default envelope without caching when missing', () => {
        const first = getClipGainEnvelope('clip-a');

        expect(first.clipId).toBe('clip-a');
        expect(Object.keys(gainEnvelopeStore.value?.envelopes ?? {})).toHaveLength(0);
    });

    it('creates and caches an envelope when using ensureClipGainEnvelope', () => {
        const first = ensureClipGainEnvelope('clip-a');
        const second = ensureClipGainEnvelope('clip-a');

        expect(first.clipId).toBe('clip-a');
        expect(second).toEqual(first);
        expect(Object.keys(gainEnvelopeStore.value?.envelopes ?? {})).toHaveLength(1);
    });

    it('returns the cached envelope directly when one exists', () => {
        // Seed a real envelope with a recognizable point, then read it back.
        setEnvelope('clip-a', {
            clipId: 'clip-a',
            enabled: false,
            points: [
                { id: 'anchor', beatOffset: 2, gainDb: -3 },
                { id: 'end', beatOffset: 8, gainDb: 0 },
            ],
        });

        const result = getClipGainEnvelope('clip-a');

        // must return the stored envelope (not the synthesized default) with its real points
        expect(result.enabled).toBe(false);
        expect(result.points).toEqual([
            { id: 'anchor', beatOffset: 2, gainDb: -3 },
            { id: 'end', beatOffset: 8, gainDb: 0 },
        ]);
    });

    it('reads from the supplied envelopes map instead of the live store when present', () => {
        setEnvelope('clip-a', {
            clipId: 'clip-a',
            enabled: true,
            points: [{ id: 'store-pt', beatOffset: 1, gainDb: -6 }],
        });

        const result = getClipGainEnvelope('clip-a', {
            'clip-a': {
                clipId: 'clip-a',
                enabled: false,
                points: [
                    { id: 'arg-pt-1', beatOffset: 0, gainDb: 0 },
                    { id: 'arg-pt-2', beatOffset: 4, gainDb: -3 },
                ],
            },
        });

        expect(result).toEqual({
            clipId: 'clip-a',
            enabled: false,
            points: [
                { id: 'arg-pt-1', beatOffset: 0, gainDb: 0 },
                { id: 'arg-pt-2', beatOffset: 4, gainDb: -3 },
            ],
        });
    });

    it('returns the default envelope without mutating the store when absent from supplied envelopes', () => {
        setEnvelope('clip-a', {
            clipId: 'clip-a',
            enabled: false,
            points: [{ id: 'store-pt', beatOffset: 2, gainDb: -9 }],
        });

        const result = getClipGainEnvelope('clip-a', {});

        expect(result).toEqual({
            clipId: 'clip-a',
            points: [{ id: 'gep-default', beatOffset: 0, gainDb: 0 }],
            enabled: true,
        });
        expect(gainEnvelopeStore.value?.envelopes['clip-a']?.points).toEqual([
            { id: 'store-pt', beatOffset: 2, gainDb: -9 },
        ]);
    });
});
