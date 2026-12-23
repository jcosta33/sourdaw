import { beforeEach, describe, expect, it, vi } from 'vitest';

import { sanitizeTrackSnapshot } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { type MidiClipNoteSnapshot } from '#/modules/MIDI/events';

import { handleReplayGeneratedMidi } from '../handleReplayGeneratedMidi';

const mocks = vi.hoisted(() => ({
    addClip: vi.fn(),
    getTrackStoreState: vi.fn(),
    hasDurableMidiGenerationResult: vi.fn(),
    restoreTrack: vi.fn(),
    setNotesForClip: vi.fn(),
}));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    addClip: mocks.addClip,
    getTrackStoreState: mocks.getTrackStoreState,
    restoreTrackAtIndex: mocks.restoreTrack,
}));
vi.mock('#/modules/MIDI/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/useCases')>()),
    setNotesForClip: mocks.setNotesForClip,
}));
vi.mock('../hasDurableMidiGenerationResult', () => ({
    hasDurableMidiGenerationResult: mocks.hasDurableMidiGenerationResult,
}));

const sourceClip = {
    id: 'source-clip',
    trackId: 'source-track',
    name: 'Source',
    startBeat: 0,
    endBeat: 4,
    type: 'midi' as const,
};
const sourceNotes = [{ id: 'source-note', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }];
const generatedNotes = [{ id: 'generated-note', pitch: 36, startBeat: 0, duration: 1, velocity: 90 }];
function makeTrack(id: string, clips: unknown[], extra: Record<string, unknown> = {}) {
    return { id, kind: 'midi', clips, alternatives: [], devices: [], midiFx: [], ...extra };
}
const invalidCurves: Array<{ name: string; note: MidiClipNoteSnapshot }> = [
    {
        name: 'duration endpoint',
        note: { ...generatedNotes[0]!, expression: { pressure: [{ offsetBeats: 1, value: 90 }] } },
    },
    { name: 'zero offset', note: { ...generatedNotes[0]!, expression: { pressure: [{ offsetBeats: 0, value: 90 }] } } },
    {
        name: 'past duration',
        note: { ...generatedNotes[0]!, expression: { pressure: [{ offsetBeats: 2, value: 90 }] } },
    },
    {
        name: 'duplicate offsets',
        note: {
            ...generatedNotes[0]!,
            expression: {
                slide: [
                    { offsetBeats: 0.25, value: 90 },
                    { offsetBeats: 0.25, value: 80 },
                ],
            },
        },
    },
    {
        name: 'out of order',
        note: {
            ...generatedNotes[0]!,
            expression: {
                slide: [
                    { offsetBeats: 0.75, value: 90 },
                    { offsetBeats: 0.25, value: 80 },
                ],
            },
        },
    },
    { name: 'empty curve', note: { ...generatedNotes[0]!, expression: { slide: [] } } },
    {
        name: 'pressure above range',
        note: { ...generatedNotes[0]!, expression: { pressure: [{ offsetBeats: 0.5, value: 128 }] } },
    },
    {
        name: 'slide above range',
        note: { ...generatedNotes[0]!, expression: { slide: [{ offsetBeats: 0.5, value: 128 }] } },
    },
    {
        name: 'bend above range',
        note: { ...generatedNotes[0]!, expression: { pitchBend: [{ offsetBeats: 0.5, value: 8192 }] } },
    },
];

describe('handleReplayGeneratedMidi', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getTrackStoreState.mockReturnValue({ tracks: [makeTrack('source-track', [sourceClip])] });
    });

    it('refuses a generated expression endpoint before creating a clip', async () => {
        mocks.hasDurableMidiGenerationResult.mockReturnValue(true);
        const result = await handleReplayGeneratedMidi.execute({
            type: 'replayGeneratedMidi',
            payload: {
                operation: {
                    kind: 'create-clip',
                    source: { trackId: 'source-track', clip: sourceClip, notes: sourceNotes },
                    targetTrackId: 'source-track',
                    clip: { ...sourceClip, id: 'generated-clip' },
                    notes: [{ ...generatedNotes[0]!, expression: { pressure: [{ offsetBeats: 1, value: 90 }] } }],
                },
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.addClip).not.toHaveBeenCalled();
        expect(mocks.setNotesForClip).not.toHaveBeenCalled();
    });

    it.each(invalidCurves)('refuses $name before any create-track side effect', async ({ note }) => {
        mocks.hasDurableMidiGenerationResult.mockReturnValue(true);
        const track = {
            id: 'generated-track',
            kind: 'midi',
            clips: [
                {
                    id: 'generated-clip',
                    trackId: 'generated-track',
                    name: 'Generated',
                    startBeat: 0,
                    endBeat: 4,
                    type: 'midi',
                },
            ],
        };
        const result = await handleReplayGeneratedMidi.execute({
            type: 'replayGeneratedMidi',
            payload: {
                operation: {
                    kind: 'create-track',
                    source: { trackId: 'source-track', clip: sourceClip, notes: sourceNotes },
                    trackJson: JSON.stringify(track),
                    trackIndex: 1,
                    clip: { ...sourceClip, id: 'generated-clip', trackId: 'generated-track', name: 'Generated' },
                    notes: [note],
                },
            },
        });
        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.restoreTrack).not.toHaveBeenCalled();
        expect(mocks.setNotesForClip).not.toHaveBeenCalled();
    });

    it('validates replace-notes expected and replacement arrays before idempotency or mutation', async () => {
        mocks.hasDurableMidiGenerationResult.mockReturnValue(true);
        const cases: Array<{ expectedNotes: MidiClipNoteSnapshot[]; replacementNotes: MidiClipNoteSnapshot[] }> = [
            { expectedNotes: [invalidCurves[0]!.note], replacementNotes: generatedNotes },
            { expectedNotes: sourceNotes, replacementNotes: [invalidCurves[1]!.note] },
        ];
        for (const { expectedNotes, replacementNotes } of cases) {
            const result = await handleReplayGeneratedMidi.execute({
                type: 'replayGeneratedMidi',
                payload: {
                    operation: {
                        kind: 'replace-notes',
                        trackId: 'source-track',
                        clip: sourceClip,
                        expectedNotes,
                        replacementNotes,
                    },
                },
            });
            expect(result).toEqual({ status: 'conflict' });
        }
        expect(mocks.hasDurableMidiGenerationResult).not.toHaveBeenCalled();
        expect(mocks.setNotesForClip).not.toHaveBeenCalled();
    });

    it('keeps an already durable valid expression replay idempotent', async () => {
        mocks.hasDurableMidiGenerationResult.mockReturnValue(true);
        const result = await handleReplayGeneratedMidi.execute({
            type: 'replayGeneratedMidi',
            payload: {
                operation: {
                    kind: 'replace-notes',
                    trackId: 'source-track',
                    clip: sourceClip,
                    expectedNotes: sourceNotes,
                    replacementNotes: [
                        { ...generatedNotes[0]!, expression: { pressure: [{ offsetBeats: 0.5, value: 90 }] } },
                    ],
                },
            },
        });
        expect(result).toEqual({ status: 'no-write' });
        expect(mocks.setNotesForClip).not.toHaveBeenCalled();
    });

    it('validates a create-clip source array before source lookup or addClip', async () => {
        const result = await handleReplayGeneratedMidi.execute({
            type: 'replayGeneratedMidi',
            payload: {
                operation: {
                    kind: 'create-clip',
                    source: { trackId: 'source-track', clip: sourceClip, notes: [invalidCurves[0]!.note] },
                    targetTrackId: 'source-track',
                    clip: { ...sourceClip, id: 'generated-clip' },
                    notes: generatedNotes,
                },
            },
        });
        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.hasDurableMidiGenerationResult).not.toHaveBeenCalled();
        expect(mocks.addClip).not.toHaveBeenCalled();
    });

    it('replaces notes only when the serialized source snapshot is still exact', async () => {
        mocks.hasDurableMidiGenerationResult.mockReturnValueOnce(false).mockReturnValueOnce(true);

        const result = await handleReplayGeneratedMidi.execute({
            type: 'replayGeneratedMidi',
            payload: {
                operation: {
                    kind: 'replace-notes',
                    trackId: 'source-track',
                    clip: sourceClip,
                    expectedNotes: sourceNotes,
                    replacementNotes: generatedNotes,
                },
            },
        });

        expect(result).toEqual({ status: 'written' });
        expect(mocks.setNotesForClip).toHaveBeenCalledWith('source-clip', generatedNotes);
    });

    it('recreates a generated track and MIDI clip with stable ids without selecting it', async () => {
        mocks.hasDurableMidiGenerationResult.mockReturnValue(true);
        const generatedTrack = {
            id: 'generated-track',
            name: 'Bass',
            kind: 'midi',
            color: '#123456',
            devices: [{ id: 'stable-device' }],
            alternatives: [{ id: 'stable-alternative' }],
            clips: [
                {
                    id: 'generated-clip',
                    trackId: 'generated-track',
                    name: 'Bassline',
                    startBeat: 0,
                    endBeat: 4,
                    type: 'midi',
                },
            ],
        };
        const trackJson = JSON.stringify(generatedTrack);
        mocks.restoreTrack.mockReturnValue(generatedTrack);

        const result = await handleReplayGeneratedMidi.execute({
            type: 'replayGeneratedMidi',
            payload: {
                operation: {
                    kind: 'create-track',
                    source: { trackId: 'source-track', clip: sourceClip, notes: sourceNotes },
                    trackJson,
                    trackIndex: 1,
                    clip: {
                        id: 'generated-clip',
                        trackId: 'generated-track',
                        name: 'Bassline',
                        startBeat: 0,
                        endBeat: 4,
                        type: 'midi',
                    },
                    notes: generatedNotes,
                },
            },
        });

        expect(mocks.restoreTrack).toHaveBeenCalledWith({
            trackJson,
            trackIndex: 1,
        });
        expect(mocks.addClip).not.toHaveBeenCalled();
        expect(mocks.setNotesForClip).toHaveBeenCalledWith('generated-clip', generatedNotes);
        expect(result).toEqual({ status: 'written' });
    });

    it('conflicts before writing when a generated clip id now exists anywhere', async () => {
        mocks.hasDurableMidiGenerationResult.mockReturnValue(true);
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [makeTrack('source-track', [sourceClip]), makeTrack('foreign-track', [{ id: 'generated-clip' }])],
        });

        const result = await handleReplayGeneratedMidi.execute({
            type: 'replayGeneratedMidi',
            payload: {
                operation: {
                    kind: 'create-clip',
                    source: { trackId: 'source-track', clip: sourceClip, notes: sourceNotes },
                    targetTrackId: 'source-track',
                    clip: {
                        id: 'generated-clip',
                        trackId: 'source-track',
                        name: 'Intro',
                        startBeat: 0,
                        endBeat: 4,
                        type: 'midi',
                    },
                    notes: generatedNotes,
                },
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.addClip).not.toHaveBeenCalled();
        expect(mocks.setNotesForClip).not.toHaveBeenCalled();
    });

    it('declares canReportConflict, validate, and canReapplyAfterDivergence for replay operations', () => {
        const replaceAction = {
            type: 'replayGeneratedMidi' as const,
            payload: {
                operation: {
                    kind: 'replace-notes' as const,
                    trackId: 'source-track',
                    clip: sourceClip,
                    expectedNotes: sourceNotes,
                    replacementNotes: generatedNotes,
                },
            },
        };
        const invalidReplaceAction = {
            type: 'replayGeneratedMidi' as const,
            payload: {
                operation: {
                    ...replaceAction.payload.operation,
                    expectedNotes: [invalidCurves[0]!.note],
                },
            },
        };

        expect(handleReplayGeneratedMidi.canReportConflict).toBe(true);
        expect(
            handleReplayGeneratedMidi.canReapplyAfterDivergence?.(replaceAction, {
                actions: [replaceAction],
                actionIndex: 0,
            })
        ).toBe(true);
        expect(
            handleReplayGeneratedMidi.canReapplyAfterDivergence?.(invalidReplaceAction, {
                actions: [invalidReplaceAction],
                actionIndex: 0,
            })
        ).toBe(false);

        mocks.hasDurableMidiGenerationResult.mockReturnValueOnce(true);
        expect(handleReplayGeneratedMidi.validate?.(replaceAction, { actions: [replaceAction], actionIndex: 0 })).toBe(
            true
        );

        mocks.hasDurableMidiGenerationResult.mockReturnValueOnce(false).mockReturnValueOnce(false);
        expect(handleReplayGeneratedMidi.validate?.(replaceAction, { actions: [replaceAction], actionIndex: 0 })).toBe(
            false
        );

        const createClipAction = {
            type: 'replayGeneratedMidi' as const,
            payload: {
                operation: {
                    kind: 'create-clip' as const,
                    source: { trackId: 'source-track', clip: sourceClip, notes: sourceNotes },
                    targetTrackId: 'source-track',
                    clip: { ...sourceClip, id: 'generated-clip' },
                    notes: generatedNotes,
                },
            },
        };
        mocks.hasDurableMidiGenerationResult.mockReturnValueOnce(true);
        expect(
            handleReplayGeneratedMidi.validate?.(createClipAction, { actions: [createClipAction], actionIndex: 0 })
        ).toBe(true);

        mocks.getTrackStoreState.mockReturnValue({
            tracks: [makeTrack('source-track', [sourceClip, { id: 'generated-clip' }])],
        });
        mocks.hasDurableMidiGenerationResult.mockReturnValueOnce(true);
        expect(
            handleReplayGeneratedMidi.validate?.(createClipAction, { actions: [createClipAction], actionIndex: 0 })
        ).toBe(false);

        const generatedClip = { ...sourceClip, id: 'generated-clip', trackId: 'generated-track', name: 'Generated' };
        const canonicalGeneratedTrack = sanitizeTrackSnapshot({
            tracks: [
                {
                    ...createTrack({ id: 'generated-track', name: 'Generated', kind: 'midi' }),
                    clips: [generatedClip],
                },
            ],
            selectedTrackId: null,
        }).tracks[0]!;
        const createTrackAction = {
            type: 'replayGeneratedMidi' as const,
            payload: {
                operation: {
                    kind: 'create-track' as const,
                    source: { trackId: 'source-track', clip: sourceClip, notes: sourceNotes },
                    trackJson: JSON.stringify(canonicalGeneratedTrack),
                    trackIndex: 1,
                    clip: generatedClip,
                    notes: generatedNotes,
                },
            },
        };
        mocks.getTrackStoreState.mockReturnValue({ tracks: [makeTrack('source-track', [sourceClip])] });
        mocks.hasDurableMidiGenerationResult.mockReturnValueOnce(true);
        expect(
            handleReplayGeneratedMidi.validate?.(createTrackAction, { actions: [createTrackAction], actionIndex: 0 })
        ).toBe(true);

        // Non-canonical trackJson must fail validate and canReapplyAfterDivergence stays false for malformed ops.
        const nonCanonicalAction = {
            ...createTrackAction,
            payload: {
                operation: {
                    ...createTrackAction.payload.operation,
                    trackJson: JSON.stringify({ id: 'generated-track', kind: 'midi', clips: [generatedClip] }),
                },
            },
        };
        mocks.hasDurableMidiGenerationResult.mockReturnValueOnce(true);
        expect(
            handleReplayGeneratedMidi.validate?.(nonCanonicalAction, { actions: [nonCanonicalAction], actionIndex: 0 })
        ).toBe(false);

        // ghostClips collision must fail validate.
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [makeTrack('source-track', [sourceClip])],
            ghostClips: [generatedClip],
        });
        mocks.hasDurableMidiGenerationResult.mockReturnValueOnce(true);
        expect(
            handleReplayGeneratedMidi.validate?.(createTrackAction, { actions: [createTrackAction], actionIndex: 0 })
        ).toBe(false);

        // Inactive alternative clip collision must fail validate.
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                makeTrack('source-track', [sourceClip], { alternatives: [{ id: 'alt-peer', clips: [generatedClip] }] }),
            ],
        });
        mocks.hasDurableMidiGenerationResult.mockReturnValueOnce(true);
        expect(
            handleReplayGeneratedMidi.validate?.(createTrackAction, { actions: [createTrackAction], actionIndex: 0 })
        ).toBe(false);

        // Internal device ID collision against live track must fail validate.
        const trackDeviceId = canonicalGeneratedTrack.devices[0]!.id;
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [makeTrack('source-track', [sourceClip], { devices: [{ id: trackDeviceId }] })],
        });
        mocks.hasDurableMidiGenerationResult.mockReturnValueOnce(true);
        expect(
            handleReplayGeneratedMidi.validate?.(createTrackAction, { actions: [createTrackAction], actionIndex: 0 })
        ).toBe(false);

        // Invalid create-clip span must fail both validate and canReapplyAfterDivergence.
        const badSpanCreateClip = {
            ...createClipAction,
            payload: {
                operation: {
                    ...createClipAction.payload.operation,
                    clip: { ...createClipAction.payload.operation.clip, startBeat: 4, endBeat: 4 },
                },
            },
        };
        mocks.getTrackStoreState.mockReturnValue({ tracks: [makeTrack('source-track', [sourceClip])] });
        mocks.hasDurableMidiGenerationResult.mockReturnValueOnce(true);
        expect(
            handleReplayGeneratedMidi.validate?.(badSpanCreateClip, { actions: [badSpanCreateClip], actionIndex: 0 })
        ).toBe(false);
        expect(
            handleReplayGeneratedMidi.canReapplyAfterDivergence?.(badSpanCreateClip, {
                actions: [badSpanCreateClip],
                actionIndex: 0,
            })
        ).toBe(false);

        // Malformed create-clip targetTrackId mismatch and create-track invalid JSON/non-canonical/dup-device/negative index fail canReapplyAfterDivergence.
        const mismatchedTargetClip = {
            ...createClipAction,
            payload: { operation: { ...createClipAction.payload.operation, targetTrackId: 'other-track' } },
        };
        const badJsonAction = {
            ...createTrackAction,
            payload: { operation: { ...createTrackAction.payload.operation, trackJson: '{bad' } },
        };
        const negativeIndexAction = {
            ...createTrackAction,
            payload: { operation: { ...createTrackAction.payload.operation, trackIndex: -1 } },
        };
        const duplicateDeviceTrack = {
            ...canonicalGeneratedTrack,
            devices: [canonicalGeneratedTrack.devices[0]!, canonicalGeneratedTrack.devices[0]!],
        };
        const duplicateDeviceAction = {
            ...createTrackAction,
            payload: {
                operation: { ...createTrackAction.payload.operation, trackJson: JSON.stringify(duplicateDeviceTrack) },
            },
        };
        for (const malformed of [
            mismatchedTargetClip,
            nonCanonicalAction,
            duplicateDeviceAction,
            badJsonAction,
            negativeIndexAction,
        ]) {
            expect(
                handleReplayGeneratedMidi.canReapplyAfterDivergence?.(malformed, {
                    actions: [malformed],
                    actionIndex: 0,
                })
            ).toBe(false);
        }

        // Degenerate create-track clip span must conflict on execute with zero side effects.
        const degenerateSpanClip = { ...generatedClip, startBeat: 4, endBeat: 4 };
        const degenerateSpanAction = {
            ...createTrackAction,
            payload: { operation: { ...createTrackAction.payload.operation, clip: degenerateSpanClip } },
        };
        mocks.getTrackStoreState.mockReturnValue({ tracks: [makeTrack('source-track', [sourceClip])] });
        mocks.hasDurableMidiGenerationResult.mockReturnValueOnce(true);
        expect(handleReplayGeneratedMidi.execute(degenerateSpanAction)).toEqual({ status: 'conflict' });
        expect(mocks.restoreTrack).not.toHaveBeenCalled();
        expect(mocks.setNotesForClip).not.toHaveBeenCalled();

        // Existing track ID collision must fail validate.
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [makeTrack('source-track', [sourceClip]), makeTrack('generated-track', [])],
        });
        mocks.hasDurableMidiGenerationResult.mockReturnValueOnce(true);
        expect(
            handleReplayGeneratedMidi.validate?.(createTrackAction, { actions: [createTrackAction], actionIndex: 0 })
        ).toBe(false);

        mocks.getTrackStoreState.mockReturnValue({ tracks: [makeTrack('source-track', [sourceClip])] });
        for (const badIndex of [-1, 2, 0.5]) {
            const outOfRangeAction = {
                ...createTrackAction,
                payload: {
                    operation: {
                        ...createTrackAction.payload.operation,
                        trackIndex: badIndex,
                    },
                },
            };
            mocks.hasDurableMidiGenerationResult.mockReturnValueOnce(true);
            expect(
                handleReplayGeneratedMidi.validate?.(outOfRangeAction, {
                    actions: [outOfRangeAction],
                    actionIndex: 0,
                })
            ).toBe(false);
        }
    });
});
