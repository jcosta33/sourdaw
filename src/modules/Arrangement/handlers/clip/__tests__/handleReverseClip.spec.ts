import { describe, it, expect, vi, beforeEach } from 'vitest';

import { projectAudioLoopPassSegments } from '#/utils/audioSourceTime';
import { resolveClipLoopOriginAdvance } from '#/utils/clipLoopOrigin';

import { handleRestoreReversedClip } from '../handleRestoreReversedClip';
import { handleReverseClip } from '../handleReverseClip';

const mocks = vi.hoisted(() => ({
    reverseClip: vi.fn(),
    getTrackStoreState: vi.fn(),
    captureClipPitchAnalysis: vi.fn(),
    getCachedAudioBuffer: vi.fn(),
    readTempoAtBeat: vi.fn<(input: { beat: number }) => number>(),
    transportTempo: 60,
    tempoMapChanges: [] as { beat: number; tempo: number; curve: 'instant' }[],
    updateClipInStore: vi.fn(),
}));

vi.mock('../../../useCases/clipEditing/reverseClip', () => ({
    reverseClip: mocks.reverseClip,
}));
vi.mock('../../../useCases/getTrackStoreState', () => ({ getTrackStoreState: mocks.getTrackStoreState }));
vi.mock('#/modules/Knead/useCases', () => ({
    captureClipPitchAnalysis: mocks.captureClipPitchAnalysis,
    restoreClipPitchAnalysis: vi.fn(),
}));
vi.mock('#/modules/AudioEngine/useCases', () => ({
    getCachedAudioBuffer: mocks.getCachedAudioBuffer,
}));
vi.mock('#/modules/Transport/stores', () => ({
    transportStore: {
        get value() {
            return { tempo: mocks.transportTempo };
        },
    },
    tempoMapStore: {
        get value() {
            return { changes: mocks.tempoMapChanges };
        },
    },
    readTempoAtBeat: ({ beat }: { beat: number }) => mocks.readTempoAtBeat({ beat }),
    readSecondsAtBeat: ({ beat }: { beat: number }) => integratedSecondsAtBeat(beat),
    readBeatAtSamples: () => {
        throw new Error('reverse never maps source seconds back to beats');
    },
}));
vi.mock('../../../stores/updateClipInStore', () => ({
    updateClipInStore: mocks.updateClipInStore,
}));

/** Song seconds at a beat through the mocked instant-step tempo map. */
function integratedSecondsAtBeat(beat: number): number {
    const steps = [...mocks.tempoMapChanges].sort((left, right) => left.beat - right.beat);
    let seconds = 0;
    let cursor = 0;
    let tempo = mocks.transportTempo;
    for (const step of steps) {
        if (step.beat >= beat) {
            break;
        }
        seconds += ((Math.max(cursor, step.beat) - cursor) * 60) / tempo;
        cursor = Math.max(cursor, step.beat);
        tempo = step.tempo;
    }
    return seconds + ((beat - cursor) * 60) / tempo;
}

describe('handleReverseClip', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.reverseClip.mockReturnValue(true);
        mocks.captureClipPitchAnalysis.mockReturnValue({});
        mocks.transportTempo = 60;
        mocks.tempoMapChanges = [];
        mocks.readTempoAtBeat.mockImplementation((_input: { beat: number }) => mocks.transportTempo);
        mocks.getCachedAudioBuffer.mockImplementation(({ bufferId }: { bufferId: string }) =>
            bufferId === 'buffer-1' ? { length: 32, sampleRate: 8 } : null
        );
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    clips: [
                        {
                            id: 'c1',
                            type: 'audio',
                            name: 'Verse',
                            audioBufferId: 'buffer-1',
                            startBeat: 0,
                            endBeat: 1,
                            audioOffsetBeats: 1,
                            fadeInBeats: 0.25,
                            fadeOutBeats: 1.5,
                        },
                    ],
                },
            ],
        });
    });

    it('executes reverseClip with the application-resolved buffer id', () => {
        const result = handleReverseClip.execute({
            type: 'reverseClip',
            payload: { clipId: 'c1', reversedBufferId: 'reversed-command-1' },
        });

        expect(mocks.reverseClip).toHaveBeenCalledWith('c1', 'reversed-command-1');
        expect(result).toEqual({ status: 'written' });
    });

    it('returns no-write when reversal is rejected', () => {
        mocks.reverseClip.mockReturnValue(false);

        const result = handleReverseClip.execute({
            type: 'reverseClip',
            payload: { clipId: 'vca-clip', reversedBufferId: 'reversed-command-1' },
        });

        expect(result).toEqual({ status: 'no-write' });
    });

    it.each(['', '   '])('refuses blank reversedBufferId %j on execute without calling reverseClip', (id) => {
        const result = handleReverseClip.execute({
            type: 'reverseClip',
            payload: { clipId: 'c1', reversedBufferId: id },
        });

        expect(result).toEqual({ status: 'conflict', reason: 'The reversed buffer ID must not be blank' });
        expect(mocks.reverseClip).not.toHaveBeenCalled();
    });

    it.each(['buffer-1', 'foreign-buffer'])(
        'refuses a reversedBufferId %s already cached or held by another clip on execute without calling reverseClip',
        (existingId) => {
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [
                    {
                        id: 't1',
                        clips: [
                            { id: 'c1', type: 'audio', name: 'Verse', audioBufferId: 'buffer-1' },
                            { id: 'c2', type: 'audio', name: 'Other', audioBufferId: 'foreign-buffer' },
                        ],
                    },
                ],
            });

            const result = handleReverseClip.execute({
                type: 'reverseClip',
                payload: { clipId: 'c1', reversedBufferId: existingId },
            });

            expect(result).toEqual({
                status: 'conflict',
                reason: `Audio buffer "${existingId}" already exists, so it cannot hold the reversed audio`,
            });
            expect(mocks.reverseClip).not.toHaveBeenCalled();
        }
    );

    it('refuses a reversedBufferId already cached without calling reverseClip', () => {
        mocks.getCachedAudioBuffer.mockImplementation(({ bufferId }: { bufferId: string }) =>
            bufferId === 'buffer-1' || bufferId === 'foreign-buffer' ? { length: 32, sampleRate: 8 } : null
        );

        const result = handleReverseClip.execute({
            type: 'reverseClip',
            payload: { clipId: 'c1', reversedBufferId: 'foreign-buffer' },
        });

        expect(result).toEqual({
            status: 'conflict',
            reason: 'Audio buffer "foreign-buffer" already exists, so it cannot hold the reversed audio',
        });
        expect(mocks.reverseClip).not.toHaveBeenCalled();
    });

    it('describes a snapshot restore, not a second reverse', () => {
        mocks.captureClipPitchAnalysis.mockReturnValue({
            blobs: [{ id: 'b1', pitchCurveCents: [1, 2] }],
            contour: { points: [{ time: 0 }], sample_rate: 48000, hop_size: 256 },
        });

        const description = handleReverseClip.describe({
            type: 'reverseClip',
            payload: { clipId: 'c1', reversedBufferId: 'reversed-command-1' },
        });

        // Reversing again would mint a third buffer, append a second " (reversed)" and
        // clear the pitch analysis for good. The inverse restores all three instead —
        // and the fades the forward run mirrored.
        expect(description.inverseAction).toEqual({
            type: 'restoreReversedClip',
            payload: {
                clipId: 'c1',
                expectedAudioBufferId: 'reversed-command-1',
                audioBufferId: 'buffer-1',
                name: 'Verse',
                fadeInBeats: 0.25,
                fadeOutBeats: 1.5,
                audioOffsetBeatsCapture: { present: true, value: 1 },
                blobs: [{ id: 'b1', pitchCurveCents: [1, 2] }],
                contour: { points: [{ time: 0 }], sample_rate: 48000, hop_size: 256 },
            },
        });
        expect(description.redoAction).toEqual({
            type: 'restoreReversedClip',
            payload: {
                clipId: 'c1',
                expectedAudioBufferId: 'buffer-1',
                audioBufferId: 'reversed-command-1',
                name: 'Verse (reversed)',
                fadeInBeats: 1.5,
                fadeOutBeats: 0.25,
                audioOffsetBeatsCapture: { present: true, value: 2 },
            },
        });
    });

    it('restores the absent audioOffsetBeats key when the modern capture recorded absence', async () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    clips: [
                        {
                            id: 'c1',
                            type: 'audio',
                            name: 'Verse',
                            audioBufferId: 'buffer-1',
                            startBeat: 0,
                            endBeat: 2,
                            fadeInBeats: 0.25,
                            fadeOutBeats: 1.5,
                        },
                    ],
                },
            ],
        });

        const description = handleReverseClip.describe({
            type: 'reverseClip',
            payload: { clipId: 'c1', reversedBufferId: 'reversed-command-1' },
        });
        const inverse = description.inverseAction;
        if (!inverse) {
            throw new Error('expected inverseAction');
        }
        expect(inverse).toMatchObject({
            type: 'restoreReversedClip',
            payload: { audioOffsetBeatsCapture: { present: false } },
        });

        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    clips: [
                        {
                            id: 'c1',
                            type: 'audio',
                            name: 'Verse (reversed)',
                            audioBufferId: 'reversed-command-1',
                            startBeat: 0,
                            endBeat: 2,
                            audioOffsetBeats: 2,
                            fadeInBeats: 1.5,
                            fadeOutBeats: 0.25,
                        },
                    ],
                },
            ],
        });

        if (inverse.type !== 'restoreReversedClip') {
            throw new Error('expected restoreReversedClip inverse');
        }

        await handleRestoreReversedClip.execute(inverse);

        const updater = mocks.updateClipInStore.mock.calls[0]?.[1];
        expect(updater).toBeTypeOf('function');
        const restored = updater({
            id: 'c1',
            type: 'audio',
            name: 'Verse (reversed)',
            audioBufferId: 'reversed-command-1',
            startBeat: 0,
            endBeat: 2,
            audioOffsetBeats: 2,
            fadeInBeats: 1.5,
            fadeOutBeats: 0.25,
        });
        expect(restored).not.toHaveProperty('audioOffsetBeats');
    });

    it('restores the original audioOffsetBeats when undo applies the inverse restore', async () => {
        const description = handleReverseClip.describe({
            type: 'reverseClip',
            payload: { clipId: 'c1', reversedBufferId: 'reversed-command-1' },
        });
        const inverse = description.inverseAction;
        if (!inverse) {
            throw new Error('expected inverseAction');
        }

        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    clips: [
                        {
                            id: 'c1',
                            type: 'audio',
                            name: 'Verse (reversed)',
                            audioBufferId: 'reversed-command-1',
                            startBeat: 0,
                            endBeat: 1,
                            audioOffsetBeats: 2,
                            fadeInBeats: 1.5,
                            fadeOutBeats: 0.25,
                        },
                    ],
                },
            ],
        });

        if (inverse.type !== 'restoreReversedClip') {
            throw new Error('expected restoreReversedClip inverse');
        }

        await handleRestoreReversedClip.execute(inverse);

        const updater = mocks.updateClipInStore.mock.calls[0]?.[1];
        expect(updater).toBeTypeOf('function');
        const restored = updater({
            id: 'c1',
            type: 'audio',
            name: 'Verse (reversed)',
            audioBufferId: 'reversed-command-1',
            startBeat: 0,
            endBeat: 1,
            audioOffsetBeats: 2,
            fadeInBeats: 1.5,
            fadeOutBeats: 0.25,
        });
        expect(restored).toMatchObject({
            audioBufferId: 'buffer-1',
            name: 'Verse',
            audioOffsetBeats: 1,
            fadeInBeats: 0.25,
            fadeOutBeats: 1.5,
        });
    });

    it('captures the lawful advanced loop source and restores its original anchor exactly', () => {
        // E1/H1 with W4 and a pass origin at1 makes [1,5) a
        // continuous complete period despite the original loop anchor at0.
        // The inverse preserves that exact clock and anchor; anchor presence
        // alone must never classify a current source window as cyclic.
        mocks.getCachedAudioBuffer.mockReturnValue({ length: 64, sampleRate: 8 });
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    clips: [
                        {
                            id: 'c1',
                            type: 'audio',
                            name: 'Verse',
                            audioBufferId: 'buffer-1',
                            startBeat: 1,
                            endBeat: 5,
                            audioOffsetBeats: 1,
                            audioOffsetSeconds: 1,
                            audioLoopStartSeconds: 4,
                            audioLoopPassEntrySeconds: 1,
                            audioLoopPassOriginBeat: 1,
                            fadeInBeats: 0.25,
                            fadeOutBeats: 1.5,
                            loopEnabled: true,
                            loopLength: 4,
                            loopOriginBeat: 0,
                        },
                    ],
                },
            ],
        });

        const description = handleReverseClip.describe({
            type: 'reverseClip',
            payload: { clipId: 'c1', reversedBufferId: 'reversed-command-1' },
        });
        expect(description.inverseAction).toMatchObject({
            type: 'restoreReversedClip',
            payload: { loopOriginBeat: 0 },
        });
        // Redo replays the forward restamp: the anchor goes to the start.
        expect(description.redoAction).toMatchObject({
            type: 'restoreReversedClip',
            payload: { loopOriginBeat: 1 },
        });

        // Post-reverse state, the figures the forward spec pins: remapped
        // offset 3, anchor restamped at start 1.
        const postReverseClip = {
            id: 'c1',
            type: 'audio' as const,
            name: 'Verse (reversed)',
            audioBufferId: 'reversed-command-1',
            startBeat: 1,
            endBeat: 5,
            audioOffsetBeats: 3,
            audioOffsetSeconds: 3,
            audioLoopStartSeconds: 3,
            audioLoopPassEntrySeconds: 3,
            audioLoopPassOriginBeat: 1,
            fadeInBeats: 1.5,
            fadeOutBeats: 0.25,
            loopEnabled: true,
            loopLength: 4,
            loopOriginBeat: 1,
        };
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', clips: [postReverseClip] }] });

        let restoredClip: typeof postReverseClip | undefined;
        mocks.updateClipInStore.mockImplementation(
            (_clipId: string, updater: (candidate: typeof postReverseClip) => typeof postReverseClip) => {
                restoredClip = updater(postReverseClip);
            }
        );

        const inverse = description.inverseAction;
        if (!inverse || inverse.type !== 'restoreReversedClip') {
            throw new Error('expected a restoreReversedClip inverse');
        }
        expect(handleRestoreReversedClip.execute(inverse)).toEqual({ status: 'written' });

        // The undo contract: the pre-reverse clip exactly, anchor included.
        expect(restoredClip!.loopOriginBeat).toBe(0);
        expect(
            resolveClipLoopOriginAdvance({
                startBeat: restoredClip!.startBeat,
                loopOriginBeat: restoredClip!.loopOriginBeat,
                loopEnabled: restoredClip!.loopEnabled === true,
            })
        ).toBe(1);
    });

    it('restores the original anchor and read when a double reverse is undone stepwise', () => {
        // Each forward mirror creates a fresh linear period. Stepwise Undo
        // restores the exact captured source clock, including the original
        // advanced-but-continuous reset, rather than deriving it from another reverse.
        mocks.getCachedAudioBuffer.mockReturnValue({ length: 64, sampleRate: 8 });
        const originalClip = {
            id: 'c1',
            type: 'audio' as const,
            name: 'Verse',
            audioBufferId: 'buffer-1',
            startBeat: 1,
            endBeat: 5,
            audioOffsetBeats: 1,
            audioOffsetSeconds: 1,
            audioLoopStartSeconds: 4,
            audioLoopPassEntrySeconds: 1,
            audioLoopPassOriginBeat: 1,
            fadeInBeats: 0.25,
            fadeOutBeats: 1.5,
            loopEnabled: true,
            loopLength: 4,
            loopOriginBeat: 0,
        };
        const postFirstReverse = {
            ...originalClip,
            audioBufferId: 'reversed-command-1',
            name: 'Verse (reversed)',
            fadeInBeats: 1.5,
            fadeOutBeats: 0.25,
            audioOffsetBeats: 3,
            audioOffsetSeconds: 3,
            audioLoopStartSeconds: 3,
            audioLoopPassEntrySeconds: 3,
            audioLoopPassOriginBeat: 1,
            loopOriginBeat: 1,
        };
        const postSecondReverse = {
            ...postFirstReverse,
            audioBufferId: 'reversed-command-2',
            name: 'Verse (reversed) (reversed)',
            fadeInBeats: 0.25,
            fadeOutBeats: 1.5,
            audioOffsetBeats: 1,
            audioOffsetSeconds: 1,
            audioLoopStartSeconds: 1,
            audioLoopPassEntrySeconds: 1,
            audioLoopPassOriginBeat: 1,
            loopOriginBeat: 1,
        };

        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', clips: [originalClip] }] });
        const first = handleReverseClip.describe({
            type: 'reverseClip',
            payload: { clipId: 'c1', reversedBufferId: 'reversed-command-1' },
        });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', clips: [postFirstReverse] }] });
        const second = handleReverseClip.describe({
            type: 'reverseClip',
            payload: { clipId: 'c1', reversedBufferId: 'reversed-command-2' },
        });
        const firstInverse = first.inverseAction;
        const secondInverse = second.inverseAction;
        const firstRedo = first.redoAction;
        if (!firstInverse || firstInverse.type !== 'restoreReversedClip') {
            throw new Error('expected the first reverse to carry a restoreReversedClip inverse');
        }
        if (!secondInverse || secondInverse.type !== 'restoreReversedClip') {
            throw new Error('expected the second reverse to carry a restoreReversedClip inverse');
        }
        if (!firstRedo || firstRedo.type !== 'restoreReversedClip') {
            throw new Error('expected the first reverse to carry a restoreReversedClip redo');
        }

        let live = postSecondReverse;
        mocks.updateClipInStore.mockImplementation(
            (_clipId: string, updater: (candidate: typeof live) => typeof live) => {
                live = updater(live);
            }
        );

        // Undo the second reverse: back to the mirrored state, anchor 1 and all.
        // The store advances with each write; the undo guard reads it live.
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', clips: [postSecondReverse] }] });
        expect(handleRestoreReversedClip.execute(secondInverse)).toEqual({ status: 'written' });
        expect(live).toMatchObject({
            audioBufferId: 'reversed-command-1',
            audioOffsetBeats: 3,
            loopOriginBeat: 1,
        });

        // Undo the first reverse: the original read, region [0,4), restored.
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', clips: [postFirstReverse] }] });
        expect(handleRestoreReversedClip.execute(firstInverse)).toEqual({ status: 'written' });
        expect(live).toMatchObject({
            audioBufferId: 'buffer-1',
            name: 'Verse',
            audioOffsetBeats: 1,
            fadeInBeats: 0.25,
            fadeOutBeats: 1.5,
            loopOriginBeat: 0,
        });
        expect(
            resolveClipLoopOriginAdvance({
                startBeat: live.startBeat,
                loopOriginBeat: live.loopOriginBeat,
                loopEnabled: live.loopEnabled === true,
            })
        ).toBe(1);

        // Redo replays the first restamp: the mirrored state, again exactly.
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', clips: [originalClip] }] });
        expect(handleRestoreReversedClip.execute(firstRedo)).toEqual({ status: 'written' });
        expect(live).toMatchObject({
            audioBufferId: 'reversed-command-1',
            audioOffsetBeats: 3,
            loopOriginBeat: 1,
        });
    });

    it('remaps redo audioOffsetBeats through the stretched source window', () => {
        mocks.getCachedAudioBuffer.mockReturnValue({
            length: 64,
            sampleRate: 8,
        });
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    clips: [
                        {
                            id: 'c1',
                            type: 'audio',
                            name: 'Verse',
                            audioBufferId: 'buffer-1',
                            startBeat: 0,
                            endBeat: 2,
                            audioOffsetBeats: 0,
                            stretchMode: 'timestretch',
                            stretchRatio: 2,
                            fadeInBeats: 0.25,
                            fadeOutBeats: 1.5,
                        },
                    ],
                },
            ],
        });

        const description = handleReverseClip.describe({
            type: 'reverseClip',
            payload: { clipId: 'c1', reversedBufferId: 'reversed-command-1' },
        });

        expect(description.redoAction).toMatchObject({
            type: 'restoreReversedClip',
            payload: { audioOffsetBeatsCapture: { present: true, value: 4 } },
        });
    });

    it('emits no inverse without a resolved buffer id', () => {
        expect(handleReverseClip.describe({ type: 'reverseClip', payload: { clipId: 'c1' } })).toEqual({
            label: 'Reverse clip',
            inverseAction: null,
        });
    });

    it('emits no inverse for a clip that carries no audio buffer', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', clips: [{ id: 'c1', type: 'midi', name: 'Verse' }] }],
        });

        expect(
            handleReverseClip.describe({
                type: 'reverseClip',
                payload: { clipId: 'c1', reversedBufferId: 'reversed-command-1' },
            })
        ).toEqual({ label: 'Reverse clip', inverseAction: null });
    });

    it('is undoable', () => {
        expect(handleReverseClip.undoable).toBe(true);
    });

    describe('canonical source entry', () => {
        type LiveClip = {
            id: string;
            type: 'audio';
            name: string;
            audioBufferId: string;
            startBeat: number;
            endBeat: number;
            fadeInBeats: number;
            fadeOutBeats: number;
            audioOffsetBeats?: number;
            audioOffsetSeconds?: number;
            audioUnwrappedOffsetSeconds?: number;
            audioLoopStartSeconds?: number;
            audioLoopPassEntrySeconds?: number;
            audioLoopPassOriginBeat?: number;
            loopEnabled?: boolean;
            loopLength?: number;
            loopOriginBeat?: number;
        };

        function readerEntrySeconds(clip: LiveClip): number {
            const segment = projectAudioLoopPassSegments({
                clip,
                loopLengthBeats: clip.endBeat - clip.startBeat,
                iterationStartBeat: clip.startBeat,
                iterationEndBeat: clip.endBeat,
                stretchRatio: 1,
                tempoAtClipStart: mocks.transportTempo,
                secondsAtBeat: (beat) => (beat * 60) / mocks.transportTempo,
            })[0];
            if (!segment) {
                throw new Error('the readers project no segment for the clip');
            }
            return segment.sourceStartSeconds;
        }

        // 60 BPM, a 4 s buffer: the clip [0, 1) enters at 0.25 s and reads to
        // 1.25 s, so the mirrored entry is 4 − 1.25 = 2.75 s.
        const originalClip: LiveClip = {
            id: 'c1',
            type: 'audio',
            name: 'Verse',
            audioBufferId: 'buffer-1',
            startBeat: 0,
            endBeat: 1,
            fadeInBeats: 0.25,
            fadeOutBeats: 1.5,
            audioOffsetBeats: 1,
            audioOffsetSeconds: 0.25,
            audioUnwrappedOffsetSeconds: 0.5,
        };
        const reversedClip: LiveClip = {
            ...originalClip,
            name: 'Verse (reversed)',
            audioBufferId: 'reversed-command-1',
            fadeInBeats: 1.5,
            fadeOutBeats: 0.25,
            audioOffsetBeats: 2,
            audioOffsetSeconds: 2.75,
            audioUnwrappedOffsetSeconds: 2.75,
        };

        function describeReverse() {
            mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', clips: [originalClip] }] });
            const description = handleReverseClip.describe({
                type: 'reverseClip',
                payload: { clipId: 'c1', reversedBufferId: 'reversed-command-1' },
            });
            const inverse = description.inverseAction;
            const redo = description.redoAction;
            if (!inverse || inverse.type !== 'restoreReversedClip') {
                throw new Error('expected a restoreReversedClip inverse');
            }
            if (!redo || redo.type !== 'restoreReversedClip') {
                throw new Error('expected a restoreReversedClip redo');
            }
            return { inverse, redo };
        }

        it('carries the original clock in the inverse and the mirrored clock in the redo', () => {
            const { inverse, redo } = describeReverse();

            expect(inverse.payload.audioSource).toEqual({
                audioOffsetSeconds: 0.25,
                audioUnwrappedOffsetSeconds: 0.5,
            });
            expect(redo.payload.audioSource).toEqual({
                audioOffsetSeconds: 2.75,
                audioUnwrappedOffsetSeconds: 2.75,
            });
        });

        it('round-trips the readers entry through undo then redo', () => {
            const { inverse, redo } = describeReverse();
            let live: LiveClip = reversedClip;
            mocks.updateClipInStore.mockImplementation(
                (_clipId: string, updater: (candidate: LiveClip) => LiveClip) => {
                    live = updater(live);
                }
            );

            mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', clips: [live] }] });
            expect(handleRestoreReversedClip.execute(inverse)).toEqual({ status: 'written' });
            expect(live).toMatchObject({ audioBufferId: 'buffer-1', audioOffsetSeconds: 0.25 });
            expect(live.audioUnwrappedOffsetSeconds).toBe(0.5);
            expect(readerEntrySeconds(live)).toBe(0.25);

            mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', clips: [live] }] });
            expect(handleRestoreReversedClip.execute(redo)).toEqual({ status: 'written' });
            expect(live).toMatchObject({ audioBufferId: 'reversed-command-1', audioOffsetSeconds: 2.75 });
            expect(live.audioUnwrappedOffsetSeconds).toBe(2.75);
            expect(readerEntrySeconds(live)).toBe(2.75);
        });

        it.each([
            'audioUnwrappedOffsetSeconds',
            'audioLoopStartSeconds',
            'audioLoopPassEntrySeconds',
            'audioLoopPassOriginBeat',
        ] as const)('restores %s absent when the capture lacks it', (field) => {
            const { inverse } = describeReverse();
            let live: LiveClip = {
                ...reversedClip,
                audioUnwrappedOffsetSeconds: 2.75,
                audioLoopStartSeconds: 2.75,
                audioLoopPassEntrySeconds: 2.75,
                audioLoopPassOriginBeat: 0,
            };
            const { [field]: _absent, ...capture } = {
                audioOffsetSeconds: 0.25,
                audioUnwrappedOffsetSeconds: 0.5,
                audioLoopStartSeconds: 0.1,
                audioLoopPassEntrySeconds: 0.2,
                audioLoopPassOriginBeat: -1,
            };
            mocks.updateClipInStore.mockImplementation(
                (_clipId: string, updater: (candidate: LiveClip) => LiveClip) => {
                    live = updater(live);
                }
            );
            mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', clips: [live] }] });

            expect(
                handleRestoreReversedClip.execute({ ...inverse, payload: { ...inverse.payload, audioSource: capture } })
            ).toEqual({ status: 'written' });

            expect(Object.hasOwn(live, field)).toBe(false);
            expect(live).toMatchObject(capture);
        });

        it('restores every provenance field of a looped clip exactly through undo then redo', () => {
            // The advanced grid is continuous: E2/H2, wrap3 and pass origin4
            // traverse source[2,4). The exact full clock still round-trips.
            mocks.getCachedAudioBuffer.mockReturnValue({ length: 80, sampleRate: 8 });
            const clock = {
                audioOffsetSeconds: 2,
                audioUnwrappedOffsetSeconds: 1.5,
                audioLoopStartSeconds: 3,
                audioLoopPassEntrySeconds: 2,
                audioLoopPassOriginBeat: 4,
            };
            const mirrored = {
                audioOffsetSeconds: 6,
                audioUnwrappedOffsetSeconds: 6,
                audioLoopStartSeconds: 6,
                audioLoopPassEntrySeconds: 6,
                audioLoopPassOriginBeat: 4,
            };
            const looped: LiveClip = {
                ...originalClip,
                startBeat: 4,
                endBeat: 6,
                loopEnabled: true,
                loopLength: 2,
                loopOriginBeat: 3,
                ...clock,
            };
            mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', clips: [looped] }] });
            const description = handleReverseClip.describe({
                type: 'reverseClip',
                payload: { clipId: 'c1', reversedBufferId: 'reversed-command-1' },
            });
            const inverse = description.inverseAction;
            const redo = description.redoAction;
            if (inverse?.type !== 'restoreReversedClip' || redo?.type !== 'restoreReversedClip') {
                throw new Error('expected restoreReversedClip inverse and redo');
            }
            expect(inverse.payload.audioSource).toEqual(clock);
            expect(redo.payload.audioSource).toEqual(mirrored);
            let live: LiveClip = {
                ...looped,
                ...mirrored,
                audioBufferId: 'reversed-command-1',
                name: 'Verse (reversed)',
                loopOriginBeat: 4,
            };
            mocks.updateClipInStore.mockImplementation(
                (_clipId: string, updater: (candidate: LiveClip) => LiveClip) => {
                    live = updater(live);
                }
            );

            mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', clips: [live] }] });
            expect(handleRestoreReversedClip.execute(inverse)).toEqual({ status: 'written' });
            expect(live).toMatchObject({ ...clock, audioBufferId: 'buffer-1', loopOriginBeat: 3 });

            mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', clips: [live] }] });
            expect(handleRestoreReversedClip.execute(redo)).toEqual({ status: 'written' });
            expect(live).toMatchObject({ ...mirrored, audioBufferId: 'reversed-command-1', loopOriginBeat: 4 });
        });

        it('mirrors one loop body in the legacy beat alias and redo source for a repeated loop', () => {
            // 60 BPM, a 4 s buffer, clip [0, 4) looped every 2 beats: each pass
            // reads 2 s of source from 0.5 s, so the mirrored loop-body entry is
            // 4 − 0.5 − 2 = 1.5 s (beat 1.5), not the whole-clip mirror.
            const repeated: LiveClip = {
                ...originalClip,
                startBeat: 0,
                endBeat: 4,
                audioOffsetBeats: 0.5,
                audioOffsetSeconds: 0.5,
                audioUnwrappedOffsetSeconds: 0.5,
                loopEnabled: true,
                loopLength: 2,
                loopOriginBeat: 0,
            };
            mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', clips: [repeated] }] });
            const description = handleReverseClip.describe({
                type: 'reverseClip',
                payload: { clipId: 'c1', reversedBufferId: 'reversed-command-1' },
            });
            const inverse = description.inverseAction;
            const redo = description.redoAction;
            if (inverse?.type !== 'restoreReversedClip' || redo?.type !== 'restoreReversedClip') {
                throw new Error('expected restoreReversedClip inverse and redo');
            }

            expect(inverse.payload.audioOffsetBeatsCapture).toEqual({ present: true, value: 0.5 });
            expect(inverse.payload.audioSource).toEqual({
                audioOffsetSeconds: 0.5,
                audioUnwrappedOffsetSeconds: 0.5,
            });
            expect(redo.payload.audioOffsetBeatsCapture).toEqual({ present: true, value: 1.5 });
            expect(redo.payload.audioSource).toEqual({
                audioOffsetSeconds: 1.5,
                audioUnwrappedOffsetSeconds: 1.5,
            });
        });

        it('captures the integrated loop-body alias for a beat-only repeated loop under a periodic tempo map', () => {
            // 120 BPM for 0.75 beats, then 240 for 0.25, repeating: one beat is
            // 0.4375 s, so the 1-beat loop body mirrors to 10 − 0.4375 = 9.5625 s
            // = 19.125 beats at the clip-start tempo.
            mocks.transportTempo = 120;
            mocks.tempoMapChanges = [
                { beat: 0, tempo: 120, curve: 'instant' },
                { beat: 0.75, tempo: 240, curve: 'instant' },
                { beat: 1, tempo: 120, curve: 'instant' },
                { beat: 1.75, tempo: 240, curve: 'instant' },
            ];
            mocks.getCachedAudioBuffer.mockReturnValue({ length: 480000, sampleRate: 48000 });
            const periodic: LiveClip = {
                id: 'c1',
                type: 'audio',
                name: 'Verse',
                audioBufferId: 'buffer-1',
                startBeat: 0,
                endBeat: 2,
                fadeInBeats: 0,
                fadeOutBeats: 0,
                audioOffsetBeats: 0,
                loopEnabled: true,
                loopLength: 1,
                loopOriginBeat: 0,
            };
            mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', clips: [periodic] }] });

            const description = handleReverseClip.describe({
                type: 'reverseClip',
                payload: { clipId: 'c1', reversedBufferId: 'reversed-command-1' },
            });
            const inverse = description.inverseAction;
            const redo = description.redoAction;
            if (inverse?.type !== 'restoreReversedClip' || redo?.type !== 'restoreReversedClip') {
                throw new Error('expected restoreReversedClip inverse and redo');
            }

            expect(inverse.payload.audioOffsetBeatsCapture).toEqual({ present: true, value: 0 });
            expect(inverse.payload.loopOriginBeat).toBe(0);
            expect(redo.payload.audioOffsetBeatsCapture).toEqual({ present: true, value: 19.125 });
            expect(redo.payload.loopOriginBeat).toBe(0);
            expect(inverse.payload).not.toHaveProperty('audioSource');
            expect(redo.payload).not.toHaveProperty('audioSource');
        });

        it('refuses a capture that is not an exact source clock before writing', () => {
            const { inverse } = describeReverse();
            mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', clips: [reversedClip] }] });

            const result = handleRestoreReversedClip.execute({
                ...inverse,
                payload: { ...inverse.payload, audioSource: { audioUnwrappedOffsetSeconds: 1 } },
            });

            expect(result).toEqual({ status: 'no-write' });
            expect(mocks.updateClipInStore).not.toHaveBeenCalled();
        });

        it('leaves a beat-only clip without a captured clock in either direction', () => {
            const { audioOffsetSeconds: _entry, audioUnwrappedOffsetSeconds: _unwrapped, ...beatOnly } = originalClip;
            mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', clips: [beatOnly] }] });

            const description = handleReverseClip.describe({
                type: 'reverseClip',
                payload: { clipId: 'c1', reversedBufferId: 'reversed-command-1' },
            });

            expect(description.inverseAction?.payload).not.toHaveProperty('audioSource');
            expect(description.redoAction?.payload).not.toHaveProperty('audioSource');
        });
    });

    describe('validation', () => {
        const action = {
            type: 'reverseClip' as const,
            payload: { clipId: 'c1', reversedBufferId: 'reversed-command-1' },
        };
        const context = { actions: [action], actionIndex: 0 };
        const baseClip = {
            id: 'c1',
            type: 'audio',
            name: 'Verse',
            audioBufferId: 'buffer-1',
            startBeat: 0,
            endBeat: 1,
            fadeInBeats: 0,
            fadeOutBeats: 0,
        };

        function seed(clip: Record<string, unknown> | null, track: Record<string, unknown> = {}): void {
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [
                    {
                        id: 't1',
                        name: 'Audio 1',
                        activeAlternativeId: 'active',
                        alternatives: [{ id: 'active', name: 'Active', clips: [] }],
                        clips: clip ? [{ ...baseClip, ...clip }] : [],
                        ...track,
                    },
                ],
            });
        }

        beforeEach(() => {
            // Only the clip's own buffer and another clip's are cached; the id this reverse mints is not.
            mocks.getCachedAudioBuffer.mockImplementation(({ bufferId }: { bufferId: string }) =>
                bufferId === 'buffer-1' || bufferId === 'foreign-buffer' ? { length: 32, sampleRate: 8 } : null
            );
        });

        it('admits an unlocked audio clip whose audio is loaded', () => {
            seed({});

            expect(handleReverseClip.validate?.(action, context)).toBe(true);
            expect(handleReverseClip.validationRefusalReason?.(action, context)).toBeNull();
        });

        it('admits a repeated linear loop so each pass can be mirrored about its body', () => {
            seed({ loopEnabled: true, endBeat: 4, loopLength: 2, audioOffsetSeconds: 0.5 });

            expect(handleReverseClip.validate?.(action, context)).toBe(true);
            expect(handleReverseClip.validationRefusalReason?.(action, context)).toBeNull();
        });

        it.each(['', '   '])('refuses a blank supplied reversed buffer id %j', (id) => {
            seed({});
            const supplied = { ...action, payload: { clipId: 'c1', reversedBufferId: id } };
            const batch = { actions: [supplied], actionIndex: 0 };

            expect(handleReverseClip.validate?.(supplied, batch)).toBe(false);
            expect(handleReverseClip.validationRefusalReason?.(supplied, batch)).toBe(
                'The reversed buffer ID must not be blank'
            );
        });

        it.each(['buffer-1', 'foreign-buffer'])(
            'refuses a supplied reversed buffer id %s that is already cached',
            (id) => {
                seed({});
                const supplied = { ...action, payload: { clipId: 'c1', reversedBufferId: id } };

                expect(handleReverseClip.validate?.(supplied, { actions: [supplied], actionIndex: 0 })).toBe(false);
                expect(
                    handleReverseClip.validationRefusalReason?.(supplied, { actions: [supplied], actionIndex: 0 })
                ).toBe(`Audio buffer "${id}" already exists, so it cannot hold the reversed audio`);
            }
        );

        it.each([
            ['a clip that does not exist', null, {}, 'Clip "c1" does not exist'],
            ['a MIDI clip', { type: 'midi' }, {}, 'Clip "c1" is not an audio clip with audio to reverse'],
            [
                'an audio clip with no audio',
                { audioBufferId: undefined },
                {},
                'Clip "c1" is not an audio clip with audio to reverse',
            ],
            ['a locked clip', { locked: true }, {}, 'Clip "Verse" on track "Audio 1" is locked'],
            ['a clip on a frozen track', {}, { frozen: true }, 'Track "Audio 1" is frozen'],
            [
                'a looping clip the source clock cannot mirror',
                { loopEnabled: true, endBeat: 4, loopLength: 3, audioOffsetSeconds: 0.5 },
                {},
                'Clip "c1" cannot be mirrored while it loops; bounce it to audio first',
            ],
        ])('refuses %s', (_name, clip, track, reason) => {
            seed(clip, track);

            expect(handleReverseClip.validate?.(action, context)).toBe(false);
            expect(handleReverseClip.validationRefusalReason?.(action, context)).toBe(reason);
        });

        it('refuses a clip whose audio is not loaded', () => {
            seed({});
            mocks.getCachedAudioBuffer.mockReturnValue(undefined);

            expect(handleReverseClip.validationRefusalReason?.(action, context)).toBe(
                'The audio of clip "c1" is not loaded'
            );
        });

        it('describes no inverse and no redo for a clip that does not exist', () => {
            seed(null);

            expect(handleReverseClip.describe(action, context)).toEqual({ label: 'Reverse clip', inverseAction: null });
        });

        it('reports conflicts and refuses execute when audioBufferId diverges after describe', () => {
            expect(handleReverseClip.canReportConflict).toBe(true);
            seed({});
            handleReverseClip.describe(action, context);
            seed({ audioBufferId: 'buffer-peer' });

            expect(handleReverseClip.compensationRefusalReason?.(action, context)).toBe('Clip "c1" state has changed');
            expect(handleReverseClip.execute(action)).toEqual({ status: 'conflict' });
            expect(mocks.reverseClip).not.toHaveBeenCalled();
        });

        it.each([
            ['name', { name: 'Peer Renamed' }],
            ['fadeInBeats', { fadeInBeats: 1.25 }],
        ])('refuses execute when %s diverges between describe and execute', (_field, override) => {
            seed({});
            handleReverseClip.describe(action, context);
            seed(override);

            expect(handleReverseClip.validate?.(action, context)).toBe(false);
            expect(handleReverseClip.compensationRefusalReason?.(action, context)).toBe('Clip "c1" state has changed');
            expect(handleReverseClip.execute(action)).toEqual({ status: 'conflict' });
            expect(mocks.reverseClip).not.toHaveBeenCalled();
        });
    });
});
