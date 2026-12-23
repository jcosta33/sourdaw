import { describe, expect, it } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';

import { isReverseClipSessionEntry } from '../isReverseClipSessionEntry';

type RestorePayload = Extract<AppAction, { type: 'restoreReversedClip' }>['payload'];
type AudioSourcePayload = NonNullable<RestorePayload['audioSource']>;

const forward: AppAction = { type: 'reverseClip', payload: { clipId: 'verse', reversedBufferId: 'reversed-1' } };

function restore(overrides: Partial<RestorePayload>): AppAction {
    return {
        type: 'restoreReversedClip',
        payload: {
            clipId: 'verse',
            expectedAudioBufferId: 'reversed-1',
            audioBufferId: 'source',
            name: 'Verse',
            fadeInBeats: 1,
            fadeOutBeats: 0.25,
            ...overrides,
        },
    };
}

function redoWith(overrides: Partial<RestorePayload> = {}): AppAction {
    return restore({
        expectedAudioBufferId: 'source',
        audioBufferId: 'reversed-1',
        name: 'Verse (reversed)',
        fadeInBeats: 0.25,
        fadeOutBeats: 1,
        ...overrides,
    });
}

function fullAudioSource(
    entrySeconds: number,
    passOriginBeat: number
): AudioSourcePayload & { audioOffsetSeconds: number } {
    return {
        audioOffsetSeconds: entrySeconds,
        audioUnwrappedOffsetSeconds: entrySeconds,
        audioLoopStartSeconds: entrySeconds,
        audioLoopPassEntrySeconds: entrySeconds,
        audioLoopPassOriginBeat: passOriginBeat,
    };
}

const inverse = restore({});
const redo = redoWith();

const fullInverseSource: AudioSourcePayload = {
    audioOffsetSeconds: 0.5,
    audioUnwrappedOffsetSeconds: 1.25,
    audioLoopStartSeconds: 0.25,
    audioLoopPassEntrySeconds: 0.75,
    audioLoopPassOriginBeat: 2,
};

const fullRedoSource = fullAudioSource(3.5, 4);

describe('isReverseClipSessionEntry', () => {
    it('accepts the entry the handler describes', () => {
        expect(isReverseClipSessionEntry({ action: forward, inverseAction: inverse, redoAction: redo })).toBe(true);
    });

    it('accepts an entry that recorded no inverse and no redo', () => {
        expect(isReverseClipSessionEntry({ action: forward, inverseAction: null })).toBe(true);
    });

    it('accepts an entry whose skipMicroFadeCapture is mirrored', () => {
        expect(
            isReverseClipSessionEntry({
                action: forward,
                inverseAction: restore({ skipMicroFadeCapture: { in: true, out: false } }),
                redoAction: restore({
                    expectedAudioBufferId: 'source',
                    audioBufferId: 'reversed-1',
                    name: 'Verse (reversed)',
                    fadeInBeats: 0.25,
                    fadeOutBeats: 1,
                    skipMicroFadeCapture: { in: false, out: true },
                }),
            })
        ).toBe(true);
    });

    it.each([
        ['absent alias capture', { present: false } as const, { present: true, value: 2.5 } as const],
        ['zero alias capture', { present: true, value: 0 } as const, { present: true, value: 1.5 } as const],
        ['nonzero alias capture', { present: true, value: 1.25 } as const, { present: true, value: 0 } as const],
    ])('accepts paired audioOffsetBeatsCapture with %s', (_name, inverseCapture, redoCapture) => {
        expect(
            isReverseClipSessionEntry({
                action: forward,
                inverseAction: restore({ audioOffsetBeatsCapture: inverseCapture }),
                redoAction: redoWith({ audioOffsetBeatsCapture: redoCapture }),
            })
        ).toBe(true);
    });

    it.each([
        ['zero inverse and nonzero redo', 0, 1.5],
        ['nonzero inverse and zero redo', 1.25, 0],
    ])('accepts legacy paired numeric audioOffsetBeats (%s)', (_name, inverseOffset, redoOffset) => {
        expect(
            isReverseClipSessionEntry({
                action: forward,
                inverseAction: restore({ audioOffsetBeats: inverseOffset }),
                redoAction: redoWith({ audioOffsetBeats: redoOffset }),
            })
        ).toBe(true);
    });

    it('accepts canonical audioSource with matching provenance keys and restamped redo fields', () => {
        expect(
            isReverseClipSessionEntry({
                action: forward,
                inverseAction: restore({ audioSource: fullInverseSource, loopOriginBeat: 2 }),
                redoAction: redoWith({ audioSource: fullRedoSource, loopOriginBeat: 4 }),
            })
        ).toBe(true);
    });

    it('accepts minimal canonical audioSource without optional provenance keys', () => {
        expect(
            isReverseClipSessionEntry({
                action: forward,
                inverseAction: restore({ audioSource: { audioOffsetSeconds: 0.5 } }),
                redoAction: redoWith({ audioSource: { audioOffsetSeconds: 3.5 } }),
            })
        ).toBe(true);
    });

    it('accepts canonical audioSource with audioLoopPassOriginBeat when loopOriginBeat is absent', () => {
        expect(
            isReverseClipSessionEntry({
                action: forward,
                inverseAction: restore({ audioSource: fullInverseSource }),
                redoAction: redoWith({ audioSource: fullRedoSource }),
            })
        ).toBe(true);
    });

    it('accepts paired loopOriginBeat without audioSource', () => {
        expect(
            isReverseClipSessionEntry({
                action: forward,
                inverseAction: restore({ loopOriginBeat: 1 }),
                redoAction: redoWith({ loopOriginBeat: 4 }),
            })
        ).toBe(true);
    });

    it('accepts undo-only pitch analysis blobs and contour on the inverse leg', () => {
        expect(
            isReverseClipSessionEntry({
                action: forward,
                inverseAction: restore({
                    blobs: [
                        {
                            id: 'blob-1',
                            startTime: 0.1,
                            endTime: 0.5,
                            pitchCenterCents: 6300,
                            originalPitchCenterCents: 6000,
                            pitchCurveCents: [0, 5, -3],
                            voicedConfidence: 0.9,
                            driftPercent: 5,
                            vibratoDepthPercent: 0,
                            vibratoRateHz: 0,
                            formantShiftCents: 0,
                            gainDb: 0,
                            muted: false,
                        },
                    ],
                    contour: {
                        points: [{ time_ms: 0, frequency_hz: 220, confidence: 0.9, voiced: true }],
                        sample_rate: 48000,
                        hop_size: 256,
                    },
                }),
                redoAction: redo,
            })
        ).toBe(true);
    });

    it.each([
        ['a redo beside no inverse', { action: forward, inverseAction: null, redoAction: redo }],
        ['an inverse beside no redo', { action: forward, inverseAction: inverse }],
        [
            'an inverse on another clip',
            { action: forward, inverseAction: restore({ clipId: 'other' }), redoAction: redo },
        ],
        [
            'a redo on another clip',
            {
                action: forward,
                inverseAction: inverse,
                redoAction: restore({
                    clipId: 'other',
                    expectedAudioBufferId: 'source',
                    audioBufferId: 'reversed-1',
                    name: 'Verse (reversed)',
                    fadeInBeats: 0.25,
                    fadeOutBeats: 1,
                }),
            },
        ],
        [
            'an inverse guarded on another buffer',
            { action: forward, inverseAction: restore({ expectedAudioBufferId: 'later' }), redoAction: redo },
        ],
        [
            'a redo that restores another buffer',
            {
                action: forward,
                inverseAction: inverse,
                redoAction: restore({
                    expectedAudioBufferId: 'source',
                    audioBufferId: 'rival',
                    name: 'Verse (reversed)',
                    fadeInBeats: 0.25,
                    fadeOutBeats: 1,
                }),
            },
        ],
        [
            'a redo guarded on another buffer',
            {
                action: forward,
                inverseAction: inverse,
                redoAction: restore({
                    expectedAudioBufferId: 'later',
                    audioBufferId: 'reversed-1',
                    name: 'Verse (reversed)',
                    fadeInBeats: 0.25,
                    fadeOutBeats: 1,
                }),
            },
        ],
        [
            'an inverse that restores the reversed buffer',
            { action: forward, inverseAction: restore({ audioBufferId: 'reversed-1' }), redoAction: redo },
        ],
        [
            'an inverse that restores no buffer',
            { action: forward, inverseAction: restore({ audioBufferId: '' }), redoAction: redo },
        ],
        [
            'a redo that does not suffix the name',
            {
                action: forward,
                inverseAction: inverse,
                redoAction: restore({
                    expectedAudioBufferId: 'source',
                    audioBufferId: 'reversed-1',
                    name: 'Verse',
                    fadeInBeats: 0.25,
                    fadeOutBeats: 1,
                }),
            },
        ],
        [
            'a redo that keeps the fades unmirrored',
            {
                action: forward,
                inverseAction: inverse,
                redoAction: restore({
                    expectedAudioBufferId: 'source',
                    audioBufferId: 'reversed-1',
                    name: 'Verse (reversed)',
                    fadeInBeats: 1,
                    fadeOutBeats: 0.25,
                }),
            },
        ],
        [
            'an action that names no minted buffer',
            {
                action: { type: 'reverseClip', payload: { clipId: 'verse' } } as AppAction,
                inverseAction: inverse,
                redoAction: redo,
            },
        ],
        ['an inverse that is not a reverse restore', { action: forward, inverseAction: forward, redoAction: redo }],
        [
            'an entry with skipMicroFadeCapture on only one side',
            {
                action: forward,
                inverseAction: restore({ skipMicroFadeCapture: { in: true, out: false } }),
                redoAction: redo,
            },
        ],
        [
            'an entry with unmirrored skipMicroFadeCapture',
            {
                action: forward,
                inverseAction: restore({ skipMicroFadeCapture: { in: true, out: false } }),
                redoAction: restore({
                    expectedAudioBufferId: 'source',
                    audioBufferId: 'reversed-1',
                    name: 'Verse (reversed)',
                    fadeInBeats: 0.25,
                    fadeOutBeats: 1,
                    skipMicroFadeCapture: { in: true, out: false },
                }),
            },
        ],
        [
            'an entry of another action',
            {
                action: { type: 'removeClip', payload: { clipId: 'verse' } } as AppAction,
                inverseAction: inverse,
                redoAction: redo,
            },
        ],
        [
            'inverse audioOffsetBeatsCapture without redo capture',
            {
                action: forward,
                inverseAction: restore({ audioOffsetBeatsCapture: { present: false } }),
                redoAction: redo,
            },
        ],
        [
            'redo audioOffsetBeatsCapture without inverse capture',
            {
                action: forward,
                inverseAction: inverse,
                redoAction: redoWith({ audioOffsetBeatsCapture: { present: true, value: 1.5 } }),
            },
        ],
        [
            'redo audioOffsetBeatsCapture with present: false',
            {
                action: forward,
                inverseAction: restore({ audioOffsetBeatsCapture: { present: true, value: 0 } }),
                redoAction: redoWith({ audioOffsetBeatsCapture: { present: false } }),
            },
        ],
        [
            'mixed audioOffsetBeatsCapture and legacy audioOffsetBeats on inverse',
            {
                action: forward,
                inverseAction: restore({ audioOffsetBeatsCapture: { present: true, value: 0 }, audioOffsetBeats: 0 }),
                redoAction: redoWith({ audioOffsetBeatsCapture: { present: true, value: 1.5 } }),
            },
        ],
        [
            'mixed audioOffsetBeatsCapture and legacy audioOffsetBeats on redo',
            {
                action: forward,
                inverseAction: restore({ audioOffsetBeatsCapture: { present: true, value: 0 } }),
                redoAction: redoWith({ audioOffsetBeatsCapture: { present: true, value: 1.5 }, audioOffsetBeats: 1.5 }),
            },
        ],
        [
            'inverse audioOffsetBeatsCapture paired with redo legacy audioOffsetBeats',
            {
                action: forward,
                inverseAction: restore({ audioOffsetBeatsCapture: { present: true, value: 0 } }),
                redoAction: redoWith({ audioOffsetBeats: 1.5 }),
            },
        ],
        [
            'inverse legacy audioOffsetBeats paired with redo audioOffsetBeatsCapture',
            {
                action: forward,
                inverseAction: restore({ audioOffsetBeats: 0 }),
                redoAction: redoWith({ audioOffsetBeatsCapture: { present: true, value: 1.5 } }),
            },
        ],
        [
            'one-sided legacy audioOffsetBeats on inverse',
            {
                action: forward,
                inverseAction: restore({ audioOffsetBeats: 0.5 }),
                redoAction: redo,
            },
        ],
        [
            'one-sided legacy audioOffsetBeats on redo',
            {
                action: forward,
                inverseAction: inverse,
                redoAction: redoWith({ audioOffsetBeats: 1.5 }),
            },
        ],
        [
            'one-sided audioSource on inverse',
            {
                action: forward,
                inverseAction: restore({ audioSource: fullInverseSource, loopOriginBeat: 2 }),
                redoAction: redoWith({ loopOriginBeat: 4 }),
            },
        ],
        [
            'one-sided audioSource on redo',
            {
                action: forward,
                inverseAction: restore({ loopOriginBeat: 2 }),
                redoAction: redoWith({ audioSource: fullRedoSource, loopOriginBeat: 4 }),
            },
        ],
        ...(
            [
                'audioUnwrappedOffsetSeconds',
                'audioLoopStartSeconds',
                'audioLoopPassEntrySeconds',
                'audioLoopPassOriginBeat',
            ] as const
        ).flatMap((field) => {
            const { [field]: _ignoredInverse, ...inverseWithout } = fullInverseSource;
            const { [field]: _ignoredRedo, ...redoWithout } = fullRedoSource;
            return [
                [
                    `audioSource missing ${field} on redo`,
                    {
                        action: forward,
                        inverseAction: restore({ audioSource: fullInverseSource, loopOriginBeat: 2 }),
                        redoAction: redoWith({ audioSource: redoWithout, loopOriginBeat: 4 }),
                    },
                ],
                [
                    `audioSource missing ${field} on inverse`,
                    {
                        action: forward,
                        inverseAction: restore({ audioSource: inverseWithout, loopOriginBeat: 2 }),
                        redoAction: redoWith({ audioSource: fullRedoSource, loopOriginBeat: 4 }),
                    },
                ],
            ] as [string, { action: AppAction; inverseAction: AppAction; redoAction: AppAction }][];
        }),
        ...(['audioUnwrappedOffsetSeconds', 'audioLoopStartSeconds', 'audioLoopPassEntrySeconds'] as const).map(
            (field) =>
                [
                    `redo audioSource restamp mismatch on ${field}`,
                    {
                        action: forward,
                        inverseAction: restore({ audioSource: fullInverseSource, loopOriginBeat: 2 }),
                        redoAction: redoWith({
                            audioSource: { ...fullRedoSource, [field]: fullRedoSource.audioOffsetSeconds + 0.5 },
                            loopOriginBeat: 4,
                        }),
                    },
                ] as [string, { action: AppAction; inverseAction: AppAction; redoAction: AppAction }]
        ),
        [
            'redo audioSource audioLoopPassOriginBeat mismatch with redo loopOriginBeat',
            {
                action: forward,
                inverseAction: restore({ audioSource: fullInverseSource, loopOriginBeat: 2 }),
                redoAction: redoWith({
                    audioSource: { ...fullRedoSource, audioLoopPassOriginBeat: 5 },
                    loopOriginBeat: 4,
                }),
            },
        ],
        [
            'non-finite audioSource field',
            {
                action: forward,
                inverseAction: restore({ audioSource: { audioOffsetSeconds: Number.NaN } }),
                redoAction: redoWith({ audioSource: { audioOffsetSeconds: 3.5 } }),
            },
        ],
        [
            'audioSource with extra unknown key',
            {
                action: forward,
                inverseAction: restore({
                    audioSource: { ...fullInverseSource, extra: 1 } as AudioSourcePayload,
                    loopOriginBeat: 2,
                }),
                redoAction: redoWith({ audioSource: fullRedoSource, loopOriginBeat: 4 }),
            },
        ],
        [
            'audioSource with provenance key but missing audioOffsetSeconds',
            {
                action: forward,
                inverseAction: restore({
                    audioSource: { audioLoopStartSeconds: 0.25 },
                }),
                redoAction: redoWith({
                    audioSource: { audioLoopStartSeconds: 3.5 },
                }),
            },
        ],
        [
            'one-sided loopOriginBeat on inverse',
            {
                action: forward,
                inverseAction: restore({ loopOriginBeat: 2 }),
                redoAction: redo,
            },
        ],
        [
            'one-sided loopOriginBeat on redo',
            {
                action: forward,
                inverseAction: inverse,
                redoAction: redoWith({ loopOriginBeat: 4 }),
            },
        ],
        [
            'forged blobs on redo',
            {
                action: forward,
                inverseAction: inverse,
                redoAction: redoWith({ blobs: [] }),
            },
        ],
        [
            'forged contour on redo',
            {
                action: forward,
                inverseAction: inverse,
                redoAction: redoWith({ contour: { points: [], sample_rate: 48000, hop_size: 256 } }),
            },
        ],
        ...(
            [
                ['present: false with extra key', { present: false, extra: 1 }],
                ['present: false with value key', { present: false, value: 0 }],
                ['present: true with extra key', { present: true, value: 1, extra: 2 }],
                ['present: true missing value', { present: true }],
                ['present: true with NaN value', { present: true, value: Number.NaN }],
                ['present: true with string value', { present: true, value: '1' }],
                ['non-boolean present', { present: 'true', value: 1 }],
            ] as const
        ).map(
            ([label, capture]) =>
                [
                    `audioOffsetBeatsCapture ${label}`,
                    {
                        action: forward,
                        inverseAction: restore({
                            audioOffsetBeatsCapture: capture as unknown as RestorePayload['audioOffsetBeatsCapture'],
                        }),
                        redoAction: redoWith({ audioOffsetBeatsCapture: { present: true, value: 1.5 } }),
                    },
                ] as [string, { action: AppAction; inverseAction: AppAction; redoAction: AppAction }]
        ),
        [
            'legacy audioOffsetBeats with NaN on inverse',
            {
                action: forward,
                inverseAction: restore({ audioOffsetBeats: Number.NaN }),
                redoAction: redoWith({ audioOffsetBeats: 1.5 }),
            },
        ],
        [
            'legacy audioOffsetBeats with NaN on redo',
            {
                action: forward,
                inverseAction: restore({ audioOffsetBeats: 0 }),
                redoAction: redoWith({ audioOffsetBeats: Number.NaN }),
            },
        ],
        [
            'loopOriginBeat with NaN on inverse',
            {
                action: forward,
                inverseAction: restore({ loopOriginBeat: Number.NaN }),
                redoAction: redoWith({ loopOriginBeat: 4 }),
            },
        ],
        [
            'loopOriginBeat with NaN on redo',
            {
                action: forward,
                inverseAction: restore({ loopOriginBeat: 2 }),
                redoAction: redoWith({ loopOriginBeat: Number.NaN }),
            },
        ],
        [
            'non-finite audioSource field on redo',
            {
                action: forward,
                inverseAction: restore({ audioSource: { audioOffsetSeconds: 0.5 } }),
                redoAction: redoWith({ audioSource: { audioOffsetSeconds: Number.NaN } }),
            },
        ],
    ])('rejects %s', (_name, entry) => {
        expect(isReverseClipSessionEntry(entry)).toBe(false);
    });
});
