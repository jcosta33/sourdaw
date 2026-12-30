import { describe, expect, it } from 'vitest';

import { collectAudioBufferIdFields } from '../collectAudioBufferIdFields';

function nestBelow(depth: number, leaf: unknown): unknown {
    let value = leaf;
    for (let level = 0; level < depth; level++) {
        value = { child: value };
    }
    return value;
}

describe('collectAudioBufferIdFields', () => {
    it('reads every buffer-named field, singular or plural, current or legacy', () => {
        const payload = {
            clip: { audioBufferId: 'clip-buffer', name: 'not-a-buffer' },
            track: { frozenBufferId: 'frozen-buffer', freezeState: { frozenBufferId: 'frozen-buffer' } },
            legacyClip: { bufferId: 'legacy-buffer' },
            reverse: { reversedBufferId: 'reversed-buffer' },
            declared: { restoresBufferIds: ['declared-a', 'declared-b'] },
            unrelated: { clipId: 'clip-id', fileId: 'file-id', bufferSize: 512 },
        };

        expect(collectAudioBufferIdFields(payload).toSorted()).toEqual([
            'clip-buffer',
            'declared-a',
            'declared-b',
            'frozen-buffer',
            'legacy-buffer',
            'reversed-buffer',
        ]);
    });

    describe('a reverse entry', () => {
        const forward = { type: 'reverseClip', payload: { clipId: 'clip', reversedBufferId: 'reversed-buffer' } };
        const inverse = {
            type: 'restoreReversedClip',
            payload: { clipId: 'clip', expectedAudioBufferId: 'reversed-buffer', audioBufferId: 'source-buffer' },
        };
        const redo = {
            type: 'restoreReversedClip',
            payload: { clipId: 'clip', expectedAudioBufferId: 'source-buffer', audioBufferId: 'reversed-buffer' },
        };

        it.each([
            ['forward action', forward, ['reversed-buffer']],
            ['inverse', inverse, ['reversed-buffer', 'source-buffer']],
            ['redo', redo, ['reversed-buffer', 'source-buffer']],
        ])('names the buffers its %s needs', (_leg, action, expected) => {
            expect(collectAudioBufferIdFields(action).toSorted()).toEqual(expected);
        });

        it('keeps both the original and the reversed buffer owned by the entry', () => {
            expect(collectAudioBufferIdFields([forward, inverse, redo]).toSorted()).toEqual([
                'reversed-buffer',
                'source-buffer',
            ]);
        });
    });

    it('reads codec-encoded entries alongside plain ones', () => {
        const encoded = {
            type: 'object',
            prototype: 'object',
            entries: [
                { key: 'audioBufferId', value: { type: 'string', value: 'encoded-buffer' } },
                { key: 'name', value: { type: 'string', value: 'encoded-name' } },
            ],
        };

        expect(collectAudioBufferIdFields({ plan: encoded })).toEqual(['encoded-buffer']);
    });

    it('finds a buffer however deep the payload nests it', () => {
        expect(collectAudioBufferIdFields(nestBelow(200, { audioBufferId: 'deep-buffer' }))).toEqual(['deep-buffer']);
    });

    it('reads a shared or repeated reference once and skips PCM', () => {
        const clip = { audioBufferId: 'shared-buffer', pcm: new Float32Array(4) };
        expect(collectAudioBufferIdFields({ before: clip, after: clip, list: [clip, clip] })).toEqual([
            'shared-buffer',
        ]);
    });

    it('reads committed loop slot buffers in an undo restore payload', () => {
        const action = {
            type: 'restoreTrack',
            payload: {
                committedLoopSlots: [
                    { id: 'loop-slots', audioBufferId: 'first-loop-pcm' },
                    { id: 'loop-slots-2', audioBufferId: 'second-loop-pcm' },
                ],
            },
        };

        expect(collectAudioBufferIdFields(action).toSorted()).toEqual(['first-loop-pcm', 'second-loop-pcm']);
    });
});
