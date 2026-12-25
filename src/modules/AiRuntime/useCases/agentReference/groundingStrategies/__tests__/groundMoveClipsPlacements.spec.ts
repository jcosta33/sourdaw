import { describe, expect, it } from 'vitest';

import { type getAppActionExecutionPolicy } from '#/modules/Command/useCases';
import { CLIP_LOOP_WINDOW_BEAT_TOLERANCE } from '#/utils/clipLoopOrigin';

import { type ProjectContext } from '../../../../models/ProjectContext';
import { getPromptClauses } from '../getPromptClauses';
import { groundMoveClipsPlacements as groundPlacements } from '../groundMoveClipsPlacements';
import { maskMoveClipsListSeparators } from '../maskMoveClipsListSeparators';
import { maskProjectReferences } from '../maskProjectReferences';
import { maskQuotedLabels } from '../maskQuotedLabels';
import { type ActionPromptScope } from '../promptScope';

function createProjectContext(): ProjectContext {
    return {
        tracks: [
            {
                id: 'track-bass',
                name: 'Bass',
                kind: 'midi',
                clips: [
                    { id: 'clip-verse', name: 'Verse', startBeat: 0, endBeat: 16, type: 'midi' },
                    { id: 'clip-hook', name: 'Hook', startBeat: 16, endBeat: 32, type: 'midi' },
                    { id: 'clip-outro', name: 'Outro', startBeat: 32, endBeat: 48, type: 'midi' },
                ],
                devices: [],
                sends: [],
            },
            {
                id: 'track-guitar',
                name: 'Guitar',
                kind: 'midi',
                clips: [{ id: 'clip-riff', name: 'Riff', startBeat: 16, endBeat: 24, type: 'midi' }],
                devices: [],
                sends: [],
            },
            {
                id: 'track-keys',
                name: 'Keys',
                kind: 'midi',
                clips: [],
                devices: [],
                sends: [],
            },
        ],
        markers: [],
        sections: [],
        tempo: 120,
        timeSignature: { numerator: 4, denominator: 4 },
        selectedClipIds: [],
        selectedTrackId: null,
        selectedTrackIds: [],
    } as unknown as ProjectContext;
}

function makeActionScope(text: string, context: ProjectContext): ActionPromptScope {
    const masked = maskMoveClipsListSeparators(maskQuotedLabels(maskProjectReferences(text, context)));
    return {
        text,
        masked,
        directional: true,
        matchedIntentPhrase: 'move',
    };
}

function createResolvers(overrides?: {
    clipResult?: { status: 'resolved'; ids: string[] } | { status: 'rejected'; reason?: string };
    trackResult?: { status: 'resolved'; id: string } | { status: 'rejected'; reason?: string };
}) {
    return {
        risk: 'bounded-reversible' as const,
        resolveClipIds: ({ assertedIds }: { assertedIds: unknown }) =>
            overrides?.clipResult ?? { status: 'resolved', ids: Array.isArray(assertedIds) ? assertedIds : [] },
        resolveDestinationTrack: ({ assertedId }: { assertedId: string }) =>
            overrides?.trackResult ?? { status: 'resolved', id: assertedId },
    };
}

function groundMoveClipsPlacements(input: {
    actionScope: ActionPromptScope;
    assertedMoves: unknown;
    context: ProjectContext;
    risk: ReturnType<typeof getAppActionExecutionPolicy>['risk'];
    resolveClipIds: ReturnType<typeof createResolvers>['resolveClipIds'];
    resolveDestinationTrack: ReturnType<typeof createResolvers>['resolveDestinationTrack'];
}) {
    return groundPlacements(input.actionScope, input.assertedMoves, input.context, {
        risk: input.risk,
        resolveClipIds: input.resolveClipIds,
        resolveDestinationTrack: input.resolveDestinationTrack,
    });
}

describe('maskMoveClipsListSeparators', () => {
    it('masks `and` and commas inside a move-clips reference list while preserving length', () => {
        const twoClips = 'move the clips clip□□□ and clip□□ to Keys at beat 32';
        const maskedTwo = maskMoveClipsListSeparators(twoClips);
        expect(maskedTwo.length).toBe(twoClips.length);
        expect(maskedTwo).toBe('move the clips clip□□□     clip□□ to Keys at beat 32');

        const threeClips = 'move clips clip□□□, clip□□ and clip□□□ into Keys at beat 32';
        const maskedThree = maskMoveClipsListSeparators(threeClips);
        expect(maskedThree.length).toBe(threeClips.length);
        expect(maskedThree).toBe('move clips clip□□□  clip□□     clip□□□ into Keys at beat 32');

        const oxfordComma = 'move the clips clip□□□, clip□□, and clip□□□ to Keys at beat 32';
        const maskedOxford = maskMoveClipsListSeparators(oxfordComma);
        expect(maskedOxford.length).toBe(oxfordComma.length);
        expect(maskedOxford).toBe('move the clips clip□□□  clip□□      clip□□□ to Keys at beat 32');
    });

    it('masks short and quoted masked clip references without hiding subsequent clause separators', () => {
        const shortAndQuoted = 'move the clips "□" and □ to Keys at beat 32 and add a marker named Drop at beat 64';
        const masked = maskMoveClipsListSeparators(shortAndQuoted);
        expect(masked.length).toBe(shortAndQuoted.length);
        expect(masked).toBe('move the clips "□"     □ to Keys at beat 32 and add a marker named Drop at beat 64');

        const clauses = getPromptClauses(shortAndQuoted, masked);
        expect(clauses).toHaveLength(2);
        expect(clauses[0]?.text).toBe('move the clips "□" and □ to Keys at beat 32');
        expect(clauses[1]?.text).toBe('add a marker named Drop at beat 64');
    });

    it('leaves a second move-clips clause and `, then` separators unmasked', () => {
        const compound =
            'move the clips clip□□□ and clip□□ to Keys at beat 32, then move the clips clip□□ and clip□□□ to Bass at beat 64';
        const masked = maskMoveClipsListSeparators(compound);
        expect(masked.length).toBe(compound.length);
        expect(masked).toContain(', then move the clips clip□□     clip□□□ to Bass at beat 64');

        const clauses = getPromptClauses(compound, masked);
        expect(clauses).toHaveLength(2);
    });
});

describe('groundMoveClipsPlacements', () => {
    it('grounds the #9057 multi-clip move with preserved relative offsets', () => {
        const context = createProjectContext();
        const result = groundMoveClipsPlacements({
            actionScope: makeActionScope('move the clips Verse and Hook to Keys at beat 32', context),
            assertedMoves: [
                { clipId: 'clip-verse', trackId: 'track-keys', startBeat: 32 },
                { clipId: 'clip-hook', trackId: 'track-keys', startBeat: 48 },
            ],
            context,
            ...createResolvers(),
        });

        expect(result).toEqual({
            status: 'resolved',
            moves: [
                { clipId: 'clip-verse', trackId: 'track-keys', startBeat: 32 },
                { clipId: 'clip-hook', trackId: 'track-keys', startBeat: 48 },
            ],
        });
    });

    it('accepts reversed mention order, three clips, non-zero min start, cross-track sources, same-track retime, `into`, and polite suffix', () => {
        const context = createProjectContext();
        const reversed = groundMoveClipsPlacements({
            actionScope: makeActionScope('move the clips Hook and Verse to Keys at beat 32', context),
            assertedMoves: [
                { clipId: 'clip-hook', trackId: 'track-keys', startBeat: 48 },
                { clipId: 'clip-verse', trackId: 'track-keys', startBeat: 32 },
            ],
            context,
            ...createResolvers(),
        });
        expect(reversed.status).toBe('resolved');

        const threeClips = groundMoveClipsPlacements({
            actionScope: makeActionScope(
                'move the clips Verse, Hook, and Outro into Keys at beat 32, please.',
                context
            ),
            assertedMoves: [
                { clipId: 'clip-verse', trackId: 'track-keys', startBeat: 32 },
                { clipId: 'clip-hook', trackId: 'track-keys', startBeat: 48 },
                { clipId: 'clip-outro', trackId: 'track-keys', startBeat: 64 },
            ],
            context,
            ...createResolvers(),
        });
        expect(threeClips.status).toBe('resolved');

        const shiftedToZero = groundMoveClipsPlacements({
            actionScope: makeActionScope('move the clips Hook and Outro to Keys at beat 0', context),
            assertedMoves: [
                { clipId: 'clip-hook', trackId: 'track-keys', startBeat: 0 },
                { clipId: 'clip-outro', trackId: 'track-keys', startBeat: 16 },
            ],
            context,
            ...createResolvers(),
        });
        expect(shiftedToZero.status).toBe('resolved');

        const crossTrack = groundMoveClipsPlacements({
            actionScope: makeActionScope('move the clips Verse and Riff to Keys at beat 10', context),
            assertedMoves: [
                { clipId: 'clip-verse', trackId: 'track-keys', startBeat: 10 },
                { clipId: 'clip-riff', trackId: 'track-keys', startBeat: 26 },
            ],
            context,
            ...createResolvers(),
        });
        expect(crossTrack.status).toBe('resolved');

        const sameTrack = groundMoveClipsPlacements({
            actionScope: makeActionScope('move the clips Verse and Hook to Bass at beat 8', context),
            assertedMoves: [
                { clipId: 'clip-verse', trackId: 'track-bass', startBeat: 8 },
                { clipId: 'clip-hook', trackId: 'track-bass', startBeat: 24 },
            ],
            context,
            ...createResolvers(),
        });
        expect(sameTrack.status).toBe('resolved');
    });

    it('accepts fractional drift within CLIP_LOOP_WINDOW_BEAT_TOLERANCE and rejects drift just outside it', () => {
        const context = createProjectContext();
        const withinTolerance = groundMoveClipsPlacements({
            actionScope: makeActionScope('move the clips Verse and Hook to Keys at beat 32', context),
            assertedMoves: [
                { clipId: 'clip-verse', trackId: 'track-keys', startBeat: 32 + CLIP_LOOP_WINDOW_BEAT_TOLERANCE / 2 },
                { clipId: 'clip-hook', trackId: 'track-keys', startBeat: 48 },
            ],
            context,
            ...createResolvers(),
        });
        expect(withinTolerance.status).toBe('resolved');

        const outsideTolerance = groundMoveClipsPlacements({
            actionScope: makeActionScope('move the clips Verse and Hook to Keys at beat 32', context),
            assertedMoves: [
                { clipId: 'clip-verse', trackId: 'track-keys', startBeat: 32 + CLIP_LOOP_WINDOW_BEAT_TOLERANCE * 2 },
                { clipId: 'clip-hook', trackId: 'track-keys', startBeat: 48 },
            ],
            context,
            ...createResolvers(),
        });
        expect(outsideTolerance).toEqual({
            status: 'rejected',
            reason: 'Provider value startBeat does not match the user request',
        });
    });

    it('rejects invalid placement shapes, duplicate clipIds, and non-finite or negative startBeats', () => {
        const context = createProjectContext();
        const scope = makeActionScope('move the clips Verse and Hook to Keys at beat 32', context);
        const invalidPayloads: unknown[] = [
            [],
            null,
            'not-an-array',
            [null],
            [['clip-verse', 'track-keys', 32]],
            [{ clipId: 'clip-verse', trackId: 'track-keys' }],
            [{ clipId: 'clip-verse', trackId: 'track-keys', startBeat: 32, extra: true }],
            [{ clipId: '', trackId: 'track-keys', startBeat: 32 }],
            [{ clipId: '   ', trackId: 'track-keys', startBeat: 32 }],
            [{ clipId: 'clip-verse', trackId: '', startBeat: 32 }],
            [{ clipId: 'clip-verse', trackId: '   ', startBeat: 32 }],
            [{ clipId: 'clip-verse', trackId: 'track-keys', startBeat: -1 }],
            [{ clipId: 'clip-verse', trackId: 'track-keys', startBeat: -0 }],
            [{ clipId: 'clip-verse', trackId: 'track-keys', startBeat: Number.NaN }],
            [{ clipId: 'clip-verse', trackId: 'track-keys', startBeat: Number.POSITIVE_INFINITY }],
            [{ clipId: 'clip-verse', trackId: 'track-keys', startBeat: Number.NEGATIVE_INFINITY }],
            [Object.assign(Object.create({ startBeat: 32 }), { clipId: 'clip-verse', trackId: 'track-keys' })],
            [JSON.parse('{"clipId":"clip-verse","trackId":"track-keys","startBeat":32,"__proto__":{"x":1}}')],
            [
                { clipId: 'clip-verse', trackId: 'track-keys', startBeat: 32 },
                { clipId: 'clip-verse', trackId: 'track-keys', startBeat: 32 },
            ],
        ];

        for (const assertedMoves of invalidPayloads) {
            const result = groundMoveClipsPlacements({
                actionScope: scope,
                assertedMoves,
                context,
                ...createResolvers(),
            });
            expect(result).toEqual({
                status: 'rejected',
                reason: 'Target moves is not grounded in the user request',
            });
        }
    });

    it('rejects missing, non-beat, multiple, suffixed, fractional, and offset-breaking beat assertions', () => {
        const context = createProjectContext();
        const moves = [
            { clipId: 'clip-verse', trackId: 'track-keys', startBeat: 32 },
            { clipId: 'clip-hook', trackId: 'track-keys', startBeat: 48 },
        ];
        const badPrompts = [
            'move the clips Verse and Hook to Keys',
            'move the clips Verse and Hook to Keys at bar 8',
            'move the clips Verse and Hook to Keys at beat 32 or beat 48',
            'move the clips Verse and Hook to Keys at beat 32 and beat 48',
            'move the clips Verse and Hook to Keys at beat 32%',
            'move the clips Verse and Hook to Keys at beat 32 bars',
            'move the clips Verse and Hook to Keys at beat 1/2',
            'move the clips Verse and Hook to Keys at bar 4 and beat 32',
            'move the clips Verse and Hook to Keys at bar 4 beat 32',
            'move the clips Verse and Hook to Keys at beat 32 + 4',
            'move the clips Verse and Hook to Keys at beat 32 (48)',
            'move the clips Verse and Hook to Keys at beat 32 or 48',
            'move the clips Verse and Hook at beat 16 to Keys at beat 32',
            'move the clips Verse and Hook to Keys at beat -0',
            'move the paperclip to Keys at beat 32',
        ];

        for (const prompt of badPrompts) {
            const result = groundMoveClipsPlacements({
                actionScope: makeActionScope(prompt, context),
                assertedMoves: moves,
                context,
                ...createResolvers(),
            });
            expect(result.status).toBe('rejected');
        }

        const collapsed = groundMoveClipsPlacements({
            actionScope: makeActionScope('move the clips Verse and Hook to Keys at beat 32', context),
            assertedMoves: [
                { clipId: 'clip-verse', trackId: 'track-keys', startBeat: 32 },
                { clipId: 'clip-hook', trackId: 'track-keys', startBeat: 32 },
            ],
            context,
            ...createResolvers(),
        });
        expect(collapsed).toEqual({
            status: 'rejected',
            reason: 'Provider value startBeat does not match the user request',
        });

        const wrongSpacing = groundMoveClipsPlacements({
            actionScope: makeActionScope('move the clips Verse and Hook to Keys at beat 32', context),
            assertedMoves: [
                { clipId: 'clip-verse', trackId: 'track-keys', startBeat: 32 },
                { clipId: 'clip-hook', trackId: 'track-keys', startBeat: 40 },
            ],
            context,
            ...createResolvers(),
        });
        expect(wrongSpacing.status).toBe('rejected');

        const wrongAnchor = groundMoveClipsPlacements({
            actionScope: makeActionScope('move the clips Verse and Hook to Keys at beat 32', context),
            assertedMoves: [
                { clipId: 'clip-verse', trackId: 'track-keys', startBeat: 16 },
                { clipId: 'clip-hook', trackId: 'track-keys', startBeat: 32 },
            ],
            context,
            ...createResolvers(),
        });
        expect(wrongAnchor.status).toBe('rejected');
    });

    it('rejects mixed tracks, indirect destinations, and resolver failures', () => {
        const context = createProjectContext();
        const validMoves = [
            { clipId: 'clip-verse', trackId: 'track-keys', startBeat: 32 },
            { clipId: 'clip-hook', trackId: 'track-keys', startBeat: 48 },
        ];

        const mixedTracks = groundMoveClipsPlacements({
            actionScope: makeActionScope('move the clips Verse and Hook to Keys at beat 32', context),
            assertedMoves: [
                { clipId: 'clip-verse', trackId: 'track-keys', startBeat: 32 },
                { clipId: 'clip-hook', trackId: 'track-guitar', startBeat: 48 },
            ],
            context,
            ...createResolvers(),
        });
        expect(mixedTracks).toEqual({
            status: 'rejected',
            reason: 'Provider target moves does not match the uniquely grounded project reference',
        });

        const indirectPrompts = [
            'move the clips Verse and Hook to align with Keys at beat 32',
            'move the clips Verse and Hook next to Keys at beat 32',
            'move the clips Verse and Hook close to Keys at beat 32',
            'move the clips Verse and Hook adjacent to Keys at beat 32',
            'move the clips Verse and Hook relative to Keys at beat 32',
            'move the clips Verse and Hook according to Keys at beat 32',
            'move the clips Verse and Hook through Keys at beat 32',
        ];
        for (const prompt of indirectPrompts) {
            const result = groundMoveClipsPlacements({
                actionScope: makeActionScope(prompt, context),
                assertedMoves: validMoves,
                context,
                ...createResolvers(),
            });
            expect(result).toEqual({
                status: 'rejected',
                reason: 'Target moves is not grounded in the user request',
            });
        }

        const ambiguousClips = groundMoveClipsPlacements({
            actionScope: makeActionScope('move the clips Verse and Hook to Keys at beat 32', context),
            assertedMoves: validMoves,
            context,
            ...createResolvers({ clipResult: { status: 'rejected', reason: 'ambiguous-target' } }),
        });
        expect(ambiguousClips).toEqual({
            status: 'rejected',
            reason: 'Target moves is ambiguous in the user request',
        });

        const mismatchedClips = groundMoveClipsPlacements({
            actionScope: makeActionScope('move the clips Verse and Hook to Keys at beat 32', context),
            assertedMoves: validMoves,
            context,
            ...createResolvers({ clipResult: { status: 'rejected', reason: 'asserted-target-mismatch' } }),
        });
        expect(mismatchedClips).toEqual({
            status: 'rejected',
            reason: 'Provider target moves does not match the exactly grounded project references',
        });

        const ambiguousTrack = groundMoveClipsPlacements({
            actionScope: makeActionScope('move the clips Verse and Hook to Keys at beat 32', context),
            assertedMoves: validMoves,
            context,
            ...createResolvers({ trackResult: { status: 'rejected', reason: 'ambiguous-target' } }),
        });
        expect(ambiguousTrack).toEqual({
            status: 'rejected',
            reason: 'Target moves is ambiguous in the user request',
        });

        const wrongTrack = groundMoveClipsPlacements({
            actionScope: makeActionScope('move the clips Verse and Hook to Keys at beat 32', context),
            assertedMoves: validMoves,
            context,
            ...createResolvers({ trackResult: { status: 'rejected', reason: 'asserted-target-mismatch' } }),
        });
        expect(wrongTrack).toEqual({
            status: 'rejected',
            reason: 'Provider target moves does not match the uniquely grounded project reference',
        });

        const missingSourceClip = groundMoveClipsPlacements({
            actionScope: makeActionScope('move the clips Verse and Hook to Keys at beat 32', context),
            assertedMoves: [
                { clipId: 'clip-missing', trackId: 'track-keys', startBeat: 32 },
                { clipId: 'clip-hook', trackId: 'track-keys', startBeat: 48 },
            ],
            context,
            ...createResolvers(),
        });
        expect(missingSourceClip).toEqual({
            status: 'rejected',
            reason: 'Target moves is not grounded in the user request',
        });

        const nonFiniteSourceContext = createProjectContext();
        nonFiniteSourceContext.tracks[0]!.clips[0]!.startBeat = Number.NaN;
        const nonFiniteSource = groundMoveClipsPlacements({
            actionScope: makeActionScope('move the clips Verse and Hook to Keys at beat 32', nonFiniteSourceContext),
            assertedMoves: validMoves,
            context: nonFiniteSourceContext,
            ...createResolvers(),
        });
        expect(nonFiniteSource).toEqual({
            status: 'rejected',
            reason: 'Target moves is not grounded in the user request',
        });
    });

    it('matches destination tracks cleanly across track wrappers, IDs, prefixes, metacharacters, and quoted clips', () => {
        const context = createProjectContext();
        context.tracks.push(
            {
                id: 'track-key',
                name: 'Key',
                kind: 'midi',
                clips: [],
                devices: [],
                sends: [],
            } as unknown as ProjectContext['tracks'][number],
            {
                id: 'track-fx',
                name: 'Synth (v2.0) beat 4',
                kind: 'midi',
                clips: [],
                devices: [],
                sends: [],
            } as unknown as ProjectContext['tracks'][number]
        );
        const toKeysMoves = [
            { clipId: 'clip-verse', trackId: 'track-keys', startBeat: 32 },
            { clipId: 'clip-hook', trackId: 'track-keys', startBeat: 48 },
        ];
        const wrappers = [
            'move the clips "Verse" and "Hook" to the Keys track at beat 32',
            'move the clips Verse and Hook to track Keys at beat 32',
            'move the clips Verse and Hook to Keys track at beat 32',
            'move the clips Verse and Hook to track-keys at beat 32',
        ];
        for (const prompt of wrappers) {
            const result = groundMoveClipsPlacements({
                actionScope: makeActionScope(prompt, context),
                assertedMoves: toKeysMoves,
                context,
                ...createResolvers(),
            });
            expect(result.status).toBe('resolved');
        }

        const metacharResult = groundMoveClipsPlacements({
            actionScope: makeActionScope('move the clips Verse and Hook to Synth (v2.0) beat 4 at beat 32', context),
            assertedMoves: [
                { clipId: 'clip-verse', trackId: 'track-fx', startBeat: 32 },
                { clipId: 'clip-hook', trackId: 'track-fx', startBeat: 48 },
            ],
            context,
            ...createResolvers(),
        });
        expect(metacharResult.status).toBe('resolved');
    });
});
