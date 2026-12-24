import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { automationStore } from '#/modules/Automation/stores';
import { LEGACY_MIDI_PROBABILITY_SEED, midiStore } from '#/modules/MIDI/stores';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { handleRestoreTrackAlternativeState } from '../handleRestoreTrackAlternativeState';

function makeClip(id: string, trackId = 't1') {
    return ClipDummy.create({ id, trackId });
}

function withReversedKeyOrder(clip: ReturnType<typeof makeClip>): ReturnType<typeof makeClip> {
    return {
        overrides: { muted: false, gain: true },
        muted: clip.muted,
        locked: clip.locked,
        color: clip.color,
        gain: clip.gain,
        fadeOutBeats: clip.fadeOutBeats,
        fadeInBeats: clip.fadeInBeats,
        audioBufferId: clip.audioBufferId,
        type: clip.type,
        endBeat: clip.endBeat,
        startBeat: clip.startBeat,
        name: clip.name,
        trackId: clip.trackId,
        id: clip.id,
    };
}

// Returned through a function call rather than an inline object literal so the
// contract's narrow `{ readonly id: string }` alternative-identity type does not
// trip an excess-property check on the `name`/`clips` fields the live track
// actually carries.
function makeAlternative(id: string, name: string, clips: ReturnType<typeof makeClip>[]) {
    return { id, name, clips };
}

const mocks = vi.hoisted(() => ({
    getTrackStoreState: vi.fn(),
    setTrackStoreState: vi.fn(),
}));

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

vi.mock('../../../useCases/setTrackStoreState', () => ({
    setTrackStoreState: mocks.setTrackStoreState,
}));

function makeTrack(overrides: Record<string, unknown> = {}) {
    return {
        id: 't1',
        activeAlternativeId: 'alt1',
        clips: [makeClip('c1')],
        alternatives: [
            { id: 'alt1', name: 'Alt 1', clips: [makeClip('c1')] },
            { id: 'alt2', name: 'Alt 2', clips: [makeClip('c2')] },
        ],
        ...overrides,
    };
}

describe('handleRestoreTrackAlternativeState', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        automationStore.set({ lanes: [] });
        takeLaneStore.set({ lanes: [] });
        midiStore.set({
            probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
            notesByClipId: {},
            ccByClipId: {},
            pitchBendByClipId: {},
        });
    });

    afterEach(() => {
        automationStore.set({ lanes: [] });
        takeLaneStore.set({ lanes: [] });
        midiStore.set({
            probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
            notesByClipId: {},
            ccByClipId: {},
            pitchBendByClipId: {},
        });
    });

    it('is not undoable — only ever dispatched by the undo engine', () => {
        expect(handleRestoreTrackAlternativeState.undoable).toBe(false);
        expect(handleRestoreTrackAlternativeState.canReportConflict).toBe(true);
    });

    it('certifies seeded expected snapshots with valid replacements in canReapplyAfterDivergence', () => {
        expect(
            handleRestoreTrackAlternativeState.canReapplyAfterDivergence?.({
                type: 'restoreTrackAlternativeState',
                payload: {
                    trackId: 't1',
                    expected: { alternatives: [], activeAlternativeId: null, clips: [] },
                    replacement: {
                        alternatives: [makeAlternative('alt1', 'Alt 1', [makeClip('c1')])],
                        activeAlternativeId: 'alt1',
                        clips: [makeClip('c1')],
                    },
                },
            })
        ).toBe(true);
    });

    it('writes the replacement alternatives, active id, and clips in one store write when the guard passes and the swap is valid', () => {
        const liveTrack = makeTrack({ clips: [makeClip('c1')] });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [liveTrack] });

        const replacementClips = [makeClip('c3')];
        const result = handleRestoreTrackAlternativeState.execute({
            type: 'restoreTrackAlternativeState',
            payload: {
                trackId: 't1',
                expected: {
                    alternatives: [{ id: 'alt1' }, { id: 'alt2' }],
                    activeAlternativeId: 'alt1',
                    clips: [makeClip('c1')],
                },
                replacement: {
                    alternatives: [
                        makeAlternative('alt1', 'Alt 1', [makeClip('c1')]),
                        makeAlternative('alt2', 'Alt 2', replacementClips),
                    ],
                    activeAlternativeId: 'alt2',
                    clips: replacementClips,
                },
            },
        });

        expect(result).toEqual({ status: 'written' });
        const firstCall = mocks.setTrackStoreState.mock.calls[0];
        if (!firstCall) {
            throw new Error('expected setTrackStoreState to have been called');
        }
        const newTrack = firstCall[0].tracks[0];
        expect(newTrack.alternatives.map((alternative: { id: string }) => alternative.id)).toEqual(['alt1', 'alt2']);
        expect(newTrack.activeAlternativeId).toBe('alt2');
        expect(newTrack.clips).toBe(replacementClips);
    });

    it('preserves live track.clips when the active alternative is not changing', () => {
        const liveTrack = makeTrack();
        mocks.getTrackStoreState.mockReturnValue({ tracks: [liveTrack] });
        const replacementClips = [makeClip('c99')];

        const result = handleRestoreTrackAlternativeState.execute({
            type: 'restoreTrackAlternativeState',
            payload: {
                trackId: 't1',
                expected: {
                    alternatives: [{ id: 'alt1' }, { id: 'alt2' }],
                    activeAlternativeId: 'alt1',
                    clips: liveTrack.clips,
                },
                replacement: {
                    alternatives: [makeAlternative('alt1', 'Alt 1', liveTrack.clips)],
                    activeAlternativeId: 'alt1',
                    clips: replacementClips,
                },
            },
        });

        expect(result).toEqual({ status: 'written' });
        const newTrack = mocks.setTrackStoreState.mock.calls[0]?.[0].tracks[0];
        expect(newTrack.activeAlternativeId).toBe('alt1');
        expect(newTrack.clips).toBe(liveTrack.clips);
    });

    it('conflicts and writes nothing when an alternative was added since capture', () => {
        const liveTrack = makeTrack({
            alternatives: [
                { id: 'alt1', name: 'Alt 1', clips: [makeClip('c1')] },
                { id: 'alt2', name: 'Alt 2', clips: [makeClip('c2')] },
                { id: 'alt3', name: 'Alt 3', clips: [] },
            ],
        });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [liveTrack] });

        const result = handleRestoreTrackAlternativeState.execute({
            type: 'restoreTrackAlternativeState',
            payload: {
                trackId: 't1',
                expected: {
                    alternatives: [{ id: 'alt1' }, { id: 'alt2' }],
                    activeAlternativeId: 'alt1',
                    clips: [],
                },
                replacement: {
                    alternatives: [makeAlternative('alt1', 'Alt 1', [])],
                    activeAlternativeId: 'alt1',
                    clips: [],
                },
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it('conflicts and writes nothing when an alternative was removed since capture', () => {
        const liveTrack = makeTrack({
            alternatives: [{ id: 'alt1', name: 'Alt 1', clips: [makeClip('c1')] }],
        });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [liveTrack] });

        const result = handleRestoreTrackAlternativeState.execute({
            type: 'restoreTrackAlternativeState',
            payload: {
                trackId: 't1',
                expected: {
                    alternatives: [{ id: 'alt1' }, { id: 'alt2' }],
                    activeAlternativeId: 'alt1',
                    clips: [],
                },
                replacement: {
                    alternatives: [makeAlternative('alt1', 'Alt 1', [])],
                    activeAlternativeId: 'alt1',
                    clips: [],
                },
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it('conflicts and writes nothing when the active alternative id changed since capture', () => {
        const liveTrack = makeTrack({ activeAlternativeId: 'alt2' });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [liveTrack] });

        const result = handleRestoreTrackAlternativeState.execute({
            type: 'restoreTrackAlternativeState',
            payload: {
                trackId: 't1',
                expected: {
                    alternatives: [{ id: 'alt1' }, { id: 'alt2' }],
                    activeAlternativeId: 'alt1',
                    clips: [],
                },
                replacement: {
                    alternatives: [makeAlternative('alt1', 'Alt 1', [])],
                    activeAlternativeId: 'alt1',
                    clips: [],
                },
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it('conflicts and writes nothing when the track no longer exists', () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [] });

        const result = handleRestoreTrackAlternativeState.execute({
            type: 'restoreTrackAlternativeState',
            payload: {
                trackId: 't1',
                expected: {
                    alternatives: [{ id: 'alt1' }, { id: 'alt2' }],
                    activeAlternativeId: 'alt1',
                    clips: [],
                },
                replacement: {
                    alternatives: [makeAlternative('alt1', 'Alt 1', [])],
                    activeAlternativeId: 'alt1',
                    clips: [],
                },
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it('refuses to restore replacement clips that fail runtime clip validation, and writes nothing', () => {
        const liveTrack = makeTrack();
        mocks.getTrackStoreState.mockReturnValue({ tracks: [liveTrack] });

        const malformedClip = makeClip('bad');
        Reflect.deleteProperty(malformedClip, 'gain');

        // Active id must actually change (alt1 -> alt2) so the handler runs the clip
        // promotion validation at all — matching exactly when the forward handler runs it.
        const result = handleRestoreTrackAlternativeState.execute({
            type: 'restoreTrackAlternativeState',
            payload: {
                trackId: 't1',
                expected: {
                    alternatives: [{ id: 'alt1' }, { id: 'alt2' }],
                    activeAlternativeId: 'alt1',
                    clips: [],
                },
                replacement: {
                    alternatives: [
                        makeAlternative('alt1', 'Alt 1', [makeClip('c1')]),
                        makeAlternative('alt2', 'Alt 2', [malformedClip]),
                    ],
                    activeAlternativeId: 'alt2',
                    clips: [malformedClip],
                },
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it('refuses promoting clips whose id another track already holds, and writes nothing', () => {
        const liveTrack = makeTrack();
        const otherTrack = { ...makeTrack({ id: 't2', clips: [makeClip('c9', 't2')] }), alternatives: [] };
        mocks.getTrackStoreState.mockReturnValue({ tracks: [liveTrack, otherTrack] });

        const collidingClips = [makeClip('c9')];
        const result = handleRestoreTrackAlternativeState.execute({
            type: 'restoreTrackAlternativeState',
            payload: {
                trackId: 't1',
                expected: {
                    alternatives: [{ id: 'alt1' }, { id: 'alt2' }],
                    activeAlternativeId: 'alt1',
                    clips: [],
                },
                replacement: {
                    alternatives: [
                        makeAlternative('alt1', 'Alt 1', [makeClip('c1')]),
                        makeAlternative('alt2', 'Alt 2', collidingClips),
                    ],
                    activeAlternativeId: 'alt2',
                    clips: collidingClips,
                },
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    // The active alternative stays alt1 in every case below, so the promotion check
    // never runs; only the restore's own shape check stands between the payload and the store.
    it('restores held clips the track store admits, including zero-length and negative-start clips', () => {
        const zeroLength = ClipDummy.create({ id: 'c-zero', trackId: 't1', startBeat: 4, endBeat: 4 });
        const zeroAlt = ClipDummy.create({ id: 'c-zero-alt', trackId: 't1', startBeat: 4, endBeat: 4 });
        const negativeStart = ClipDummy.create({ id: 'c-negative', trackId: 't1', startBeat: -2, endBeat: 2 });
        const liveTrack = makeTrack({
            clips: [zeroLength],
            alternatives: [makeAlternative('alt1', 'Alt 1', [zeroLength])],
        });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [liveTrack] });

        const result = handleRestoreTrackAlternativeState.execute({
            type: 'restoreTrackAlternativeState',
            payload: {
                trackId: 't1',
                expected: {
                    alternatives: [{ id: 'alt1' }],
                    activeAlternativeId: 'alt1',
                    clips: [],
                },
                replacement: {
                    alternatives: [
                        makeAlternative('alt1', 'Alt 1', [zeroLength]),
                        makeAlternative('alt2', 'Alt 2', [zeroAlt, negativeStart]),
                    ],
                    activeAlternativeId: 'alt1',
                    clips: [zeroLength],
                },
            },
        });

        expect(result).toEqual({ status: 'written' });
        const updatedTrack = mocks.setTrackStoreState.mock.calls[0]?.[0].tracks[0];
        expect(updatedTrack.clips).toEqual([zeroLength]);
        expect(updatedTrack.alternatives[1]?.clips).toEqual([zeroAlt, negativeStart]);
    });

    it('inactive restore preserves unrelated live track.clips and live surviving alternatives', () => {
        const liveTrack = makeTrack({
            clips: [makeClip('c1'), makeClip('peer-live')],
            alternatives: [makeAlternative('alt1', 'Alt 1 Peer Renamed', [makeClip('c1')])],
        });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [liveTrack] });

        const result = handleRestoreTrackAlternativeState.execute({
            type: 'restoreTrackAlternativeState',
            payload: {
                trackId: 't1',
                expected: {
                    alternatives: [{ id: 'alt1' }],
                    activeAlternativeId: 'alt1',
                    clips: [],
                },
                replacement: {
                    alternatives: [
                        makeAlternative('alt1', 'Alt 1', [makeClip('c1')]),
                        makeAlternative('alt2', 'Alt 2 Restored', [makeClip('c2')]),
                    ],
                    activeAlternativeId: 'alt1',
                    clips: [],
                },
            },
        });

        expect(result).toEqual({ status: 'written' });
        const updatedTrack = mocks.setTrackStoreState.mock.calls[0]?.[0].tracks[0];
        expect(updatedTrack.clips.map((c: { id: string }) => c.id)).toEqual(['c1', 'peer-live']);
        expect(updatedTrack.alternatives[0].name).toBe('Alt 1 Peer Renamed');
        expect(updatedTrack.alternatives[1].name).toBe('Alt 2 Restored');
    });

    it('active-switch restore conflicts and writes nothing when live track.clips differs from expected.clips', () => {
        const liveTrack = makeTrack({ clips: [makeClip('c1'), makeClip('unexpected')] });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [liveTrack] });

        const result = handleRestoreTrackAlternativeState.execute({
            type: 'restoreTrackAlternativeState',
            payload: {
                trackId: 't1',
                expected: {
                    alternatives: [{ id: 'alt1' }, { id: 'alt2' }],
                    activeAlternativeId: 'alt1',
                    clips: [makeClip('c1')],
                },
                replacement: {
                    alternatives: [makeAlternative('alt2', 'Alt 2', [makeClip('c2')])],
                    activeAlternativeId: 'alt2',
                    clips: [makeClip('c2')],
                },
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it.each([
        ['name', makeAlternative('alt2', 'Alt 2 Diverged', [makeClip('c2')])],
        ['clips', makeAlternative('alt2', 'Alt 2', [makeClip('c2'), makeClip('c2-peer')])],
    ] as const)(
        'inactive removal (redo) conflicts and writes nothing when removed alternative %s diverged',
        (_label, divergedAlt2) => {
            const liveTrack = makeTrack({
                alternatives: [makeAlternative('alt1', 'Alt 1', [makeClip('c1')]), divergedAlt2],
            });
            mocks.getTrackStoreState.mockReturnValue({ tracks: [liveTrack] });

            const result = handleRestoreTrackAlternativeState.execute({
                type: 'restoreTrackAlternativeState',
                payload: {
                    trackId: 't1',
                    expected: {
                        alternatives: [
                            makeAlternative('alt1', 'Alt 1', [makeClip('c1')]),
                            makeAlternative('alt2', 'Alt 2', [makeClip('c2')]),
                        ],
                        activeAlternativeId: 'alt1',
                        clips: [],
                    },
                    replacement: {
                        alternatives: [makeAlternative('alt1', 'Alt 1', [makeClip('c1')])],
                        activeAlternativeId: 'alt1',
                        clips: [],
                    },
                },
            });

            expect(result).toEqual({ status: 'conflict' });
            expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
        }
    );

    it('legacy restore conflicts and writes nothing when restored alternative clip id collides with live held clip', () => {
        const liveTrack = makeTrack({
            clips: [makeClip('c2')],
            alternatives: [makeAlternative('alt1', 'Alt 1', [makeClip('c1')])],
        });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [liveTrack] });

        const result = handleRestoreTrackAlternativeState.execute({
            type: 'restoreTrackAlternativeState',
            payload: {
                trackId: 't1',
                expected: {
                    alternatives: [{ id: 'alt1' }],
                    activeAlternativeId: 'alt1',
                    clips: [],
                },
                replacement: {
                    alternatives: [
                        makeAlternative('alt1', 'Alt 1', [makeClip('c1')]),
                        makeAlternative('alt2', 'Alt 2', [makeClip('c2')]),
                    ],
                    activeAlternativeId: 'alt1',
                    clips: [],
                },
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it.each([
        ['isInlineEditing: true', (clip: ReturnType<typeof makeClip>) => ({ ...clip, isInlineEditing: true })],
        [
            'default kneadState absent from expected',
            (clip: ReturnType<typeof makeClip>) => ({
                ...clip,
                kneadState: { blobs: [], retuneSpeedMs: 50, humanizePercent: 0, formantPreserve: true },
            }),
        ],
        ['reordered clip object keys', withReversedKeyOrder],
    ] as const)('active-switch restore (alt1 -> alt2) succeeds despite %s', (_label, mutateLiveClip) => {
        const baseClip = { ...makeClip('c1'), overrides: { gain: true, muted: false } };
        const liveTrack = makeTrack({
            clips: [mutateLiveClip(baseClip)],
            alternatives: [
                makeAlternative('alt1', 'Alt 1', [baseClip]),
                makeAlternative('alt2', 'Alt 2', [makeClip('c2')]),
            ],
        });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [liveTrack] });

        const result = handleRestoreTrackAlternativeState.execute({
            type: 'restoreTrackAlternativeState',
            payload: {
                trackId: 't1',
                expected: {
                    alternatives: [{ id: 'alt1' }, { id: 'alt2' }],
                    activeAlternativeId: 'alt1',
                    clips: [baseClip],
                },
                replacement: {
                    alternatives: [
                        makeAlternative('alt1', 'Alt 1', [baseClip]),
                        makeAlternative('alt2', 'Alt 2', [makeClip('c2')]),
                    ],
                    activeAlternativeId: 'alt2',
                    clips: [makeClip('c2')],
                },
            },
        });

        expect(result).toEqual({ status: 'written' });
        expect(mocks.setTrackStoreState).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['isInlineEditing: true', (clip: ReturnType<typeof makeClip>) => ({ ...clip, isInlineEditing: true })],
        [
            'default kneadState absent from expected',
            (clip: ReturnType<typeof makeClip>) => ({
                ...clip,
                kneadState: { blobs: [], retuneSpeedMs: 50, humanizePercent: 0, formantPreserve: true },
            }),
        ],
        ['reordered clip object keys', withReversedKeyOrder],
    ] as const)(
        'inactive-removal redo succeeds despite %s on the removed alternative clip',
        (_label, mutateLiveClip) => {
            const baseAlt2Clip = { ...makeClip('c2'), overrides: { gain: true, muted: false } };
            const liveTrack = makeTrack({
                clips: [makeClip('c1')],
                alternatives: [
                    makeAlternative('alt1', 'Alt 1', [makeClip('c1')]),
                    makeAlternative('alt2', 'Alt 2', [mutateLiveClip(baseAlt2Clip)]),
                ],
            });
            mocks.getTrackStoreState.mockReturnValue({ tracks: [liveTrack] });

            const result = handleRestoreTrackAlternativeState.execute({
                type: 'restoreTrackAlternativeState',
                payload: {
                    trackId: 't1',
                    expected: {
                        alternatives: [
                            makeAlternative('alt1', 'Alt 1', [makeClip('c1')]),
                            makeAlternative('alt2', 'Alt 2', [baseAlt2Clip]),
                        ],
                        activeAlternativeId: 'alt1',
                        clips: [makeClip('c1')],
                    },
                    replacement: {
                        alternatives: [makeAlternative('alt1', 'Alt 1', [makeClip('c1')])],
                        activeAlternativeId: 'alt1',
                        clips: [makeClip('c1')],
                    },
                },
            });

            expect(result).toEqual({ status: 'written' });
            expect(mocks.setTrackStoreState).toHaveBeenCalledTimes(1);
        }
    );

    it.each([
        ['a non-finite end beat', { endBeat: Number.NaN }],
        ['a key no clip carries', { unknownField: true }],
    ])('refuses a replacement clip with %s, and writes nothing', (_label, override) => {
        const liveTrack = makeTrack();
        mocks.getTrackStoreState.mockReturnValue({ tracks: [liveTrack] });
        const malformed = { ...makeClip('c1'), ...override };

        const result = handleRestoreTrackAlternativeState.execute({
            type: 'restoreTrackAlternativeState',
            payload: {
                trackId: 't1',
                expected: {
                    alternatives: [{ id: 'alt1' }, { id: 'alt2' }],
                    activeAlternativeId: 'alt1',
                    clips: [],
                },
                replacement: {
                    alternatives: [makeAlternative('alt1', 'Alt 1', liveTrack.clips)],
                    activeAlternativeId: 'alt1',
                    clips: [malformed],
                },
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it('refuses a replacement alternative that carries only its id, and writes nothing', () => {
        const liveTrack = makeTrack();
        mocks.getTrackStoreState.mockReturnValue({ tracks: [liveTrack] });

        const result = handleRestoreTrackAlternativeState.execute({
            type: 'restoreTrackAlternativeState',
            payload: {
                trackId: 't1',
                expected: {
                    alternatives: [{ id: 'alt1' }, { id: 'alt2' }],
                    activeAlternativeId: 'alt1',
                    clips: [],
                },
                replacement: {
                    alternatives: [makeAlternative('alt1', 'Alt 1', liveTrack.clips), { id: 'alt2' }],
                    activeAlternativeId: 'alt1',
                    clips: liveTrack.clips,
                },
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it('refuses replacement clips that carry only their placement, and writes nothing', () => {
        const liveTrack = makeTrack();
        mocks.getTrackStoreState.mockReturnValue({ tracks: [liveTrack] });

        const result = handleRestoreTrackAlternativeState.execute({
            type: 'restoreTrackAlternativeState',
            payload: {
                trackId: 't1',
                expected: {
                    alternatives: [{ id: 'alt1' }, { id: 'alt2' }],
                    activeAlternativeId: 'alt1',
                    clips: [],
                },
                replacement: {
                    alternatives: [makeAlternative('alt1', 'Alt 1', liveTrack.clips)],
                    activeAlternativeId: 'alt1',
                    clips: [{ id: 'c1', trackId: 't1', startBeat: 0, endBeat: 4 }],
                },
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    describe('isNoop', () => {
        it('is true when the live state already matches the replacement', () => {
            const liveTrack = makeTrack();
            mocks.getTrackStoreState.mockReturnValue({ tracks: [liveTrack] });

            const isNoop = handleRestoreTrackAlternativeState.isNoop?.({
                type: 'restoreTrackAlternativeState',
                payload: {
                    trackId: 't1',
                    expected: { alternatives: [], activeAlternativeId: null, clips: [] },
                    replacement: {
                        alternatives: [{ id: 'alt1' }, { id: 'alt2' }],
                        activeAlternativeId: 'alt1',
                        clips: [],
                    },
                },
            });

            expect(isNoop).toBe(true);
        });

        it('is false when the live state differs from the replacement', () => {
            const liveTrack = makeTrack();
            mocks.getTrackStoreState.mockReturnValue({ tracks: [liveTrack] });

            const isNoop = handleRestoreTrackAlternativeState.isNoop?.({
                type: 'restoreTrackAlternativeState',
                payload: {
                    trackId: 't1',
                    expected: { alternatives: [], activeAlternativeId: null, clips: [] },
                    replacement: {
                        alternatives: [{ id: 'alt1' }],
                        activeAlternativeId: 'alt1',
                        clips: [],
                    },
                },
            });

            expect(isNoop).toBe(false);
        });

        it.each([
            [
                'gain',
                () => {
                    const base = makeClip('c1');
                    return { base, live: { ...base, gain: 0.25 } };
                },
            ],
            [
                'startBeat',
                () => {
                    const base = makeClip('c1');
                    return { base, live: { ...base, startBeat: 2 } };
                },
            ],
            [
                'overrides',
                () => {
                    const base = makeClip('c1');
                    return { base, live: { ...base, overrides: { gain: true } } };
                },
            ],
            [
                'non-default kneadState',
                () => {
                    const kneadState = {
                        blobs: [
                            {
                                id: 'blob-1',
                                startTime: 0,
                                endTime: 1,
                                pitchCenterCents: 20,
                                pitchCurveCents: [0, 20],
                                voicedConfidence: 0.9,
                            },
                        ],
                        retuneSpeedMs: 50,
                        humanizePercent: 0,
                        formantPreserve: true,
                    };
                    const base = { ...makeClip('c1'), kneadState };
                    return { base, live: { ...base, kneadState: { ...kneadState, retuneSpeedMs: 40 } } };
                },
            ],
        ] as const)('is false on active switch when track.clips %s differs', (_label, createPair) => {
            const { base: baseClip, live: liveClip } = createPair();
            const liveTrack = makeTrack({
                clips: [liveClip],
                alternatives: [
                    makeAlternative('alt1', 'Alt 1', [baseClip]),
                    makeAlternative('alt2', 'Alt 2', [makeClip('c2')]),
                ],
            });
            mocks.getTrackStoreState.mockReturnValue({ tracks: [liveTrack] });

            const isNoop = handleRestoreTrackAlternativeState.isNoop?.({
                type: 'restoreTrackAlternativeState',
                payload: {
                    trackId: 't1',
                    expected: {
                        alternatives: [{ id: 'alt1' }, { id: 'alt2' }],
                        activeAlternativeId: 'alt2',
                        clips: [makeClip('c2')],
                    },
                    replacement: {
                        alternatives: [
                            makeAlternative('alt1', 'Alt 1', [baseClip]),
                            makeAlternative('alt2', 'Alt 2', [makeClip('c2')]),
                        ],
                        activeAlternativeId: 'alt1',
                        clips: [baseClip],
                    },
                },
            });

            expect(isNoop).toBe(false);
        });

        it.each([
            [
                'name',
                () => ({
                    liveAlt2: makeAlternative('alt2', 'Alt 2 Diverged', [makeClip('c2')]),
                    replacementAlt2: makeAlternative('alt2', 'Alt 2', [makeClip('c2')]),
                }),
            ],
            [
                'gain',
                () => ({
                    liveAlt2: makeAlternative('alt2', 'Alt 2', [{ ...makeClip('c2'), gain: 0.25 }]),
                    replacementAlt2: makeAlternative('alt2', 'Alt 2', [makeClip('c2')]),
                }),
            ],
            [
                'startBeat',
                () => ({
                    liveAlt2: makeAlternative('alt2', 'Alt 2', [{ ...makeClip('c2'), startBeat: 2 }]),
                    replacementAlt2: makeAlternative('alt2', 'Alt 2', [makeClip('c2')]),
                }),
            ],
            [
                'overrides',
                () => ({
                    liveAlt2: makeAlternative('alt2', 'Alt 2', [{ ...makeClip('c2'), overrides: { gain: true } }]),
                    replacementAlt2: makeAlternative('alt2', 'Alt 2', [makeClip('c2')]),
                }),
            ],
            [
                'non-default kneadState',
                () => {
                    const kneadState = {
                        blobs: [
                            {
                                id: 'blob-1',
                                startTime: 0,
                                endTime: 1,
                                pitchCenterCents: 20,
                                pitchCurveCents: [0, 20],
                                voicedConfidence: 0.9,
                            },
                        ],
                        retuneSpeedMs: 50,
                        humanizePercent: 0,
                        formantPreserve: true,
                    };
                    return {
                        liveAlt2: makeAlternative('alt2', 'Alt 2', [
                            { ...makeClip('c2'), kneadState: { ...kneadState, retuneSpeedMs: 40 } },
                        ]),
                        replacementAlt2: makeAlternative('alt2', 'Alt 2', [{ ...makeClip('c2'), kneadState }]),
                    };
                },
            ],
        ] as const)('is false when replacement alternative %s differs from live alternative', (_label, createPair) => {
            const { liveAlt2, replacementAlt2 } = createPair();
            const liveTrack = makeTrack({
                alternatives: [makeAlternative('alt1', 'Alt 1', [makeClip('c1')]), liveAlt2],
            });
            mocks.getTrackStoreState.mockReturnValue({ tracks: [liveTrack] });

            const isNoop = handleRestoreTrackAlternativeState.isNoop?.({
                type: 'restoreTrackAlternativeState',
                payload: {
                    trackId: 't1',
                    expected: { alternatives: [], activeAlternativeId: null, clips: [] },
                    replacement: {
                        alternatives: [makeAlternative('alt1', 'Alt 1', [makeClip('c1')]), replacementAlt2],
                        activeAlternativeId: 'alt1',
                        clips: [makeClip('c1')],
                    },
                },
            });

            expect(isNoop).toBe(false);
        });

        it('checks retiredClips against live MIDI, clip automation lanes, and take lanes (including indices)', () => {
            const liveTrack = makeTrack({
                alternatives: [
                    makeAlternative('alt1', 'Alt 1', [makeClip('c1')]),
                    makeAlternative('alt2', 'Alt 2', [makeClip('c2')]),
                ],
            });
            mocks.getTrackStoreState.mockReturnValue({ tracks: [liveTrack] });

            const note = { id: 'n1', pitch: 60, startBeat: 0, duration: 1, velocity: 100 };
            const clipLane = {
                id: 'lane-c2',
                trackId: 't1',
                clipId: 'c2',
                parameterId: 'gain',
                parameterName: 'Gain',
                points: [{ id: 'p1', beat: 0, value: 0.5, curve: 'linear' as const, tension: 0 }],
                objects: [],
                visible: true,
                enabled: true,
                collapsed: false,
                minValue: 0,
                maxValue: 1,
            };
            const takeLane = {
                id: 'takes-t1',
                trackId: 't1',
                takes: [{ id: 'take-1', clipId: 'c2', name: 'take-1', startBeat: 0, endBeat: 2, selected: false }],
                activeCompRegions: [{ takeId: 'take-1', startBeat: 0, endBeat: 2 }],
            };

            midiStore.set({
                probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
                notesByClipId: { c2: [note] },
                ccByClipId: {},
                pitchBendByClipId: {},
            });
            automationStore.set({ lanes: [clipLane] });
            takeLaneStore.set({ lanes: [takeLane] });

            const matchingRetired = {
                clipIds: ['c2'],
                midiNotesByClipId: { c2: [note] },
                midiCcByClipId: {},
                midiPitchBendByClipId: {},
                clipSatellites: [],
                clipAutomationLanes: [{ index: 0, lane: structuredClone(automationStore.value!.lanes[0]!) }],
                takeLaneIds: ['takes-t1'],
                takeLanes: [{ laneIndex: 0, lane: structuredClone(takeLaneStore.value!.lanes[0]!) }],
            };

            const makeAction = (retiredClips: typeof matchingRetired) => ({
                type: 'restoreTrackAlternativeState' as const,
                payload: {
                    trackId: 't1',
                    expected: { alternatives: [], activeAlternativeId: null, clips: [] },
                    replacement: {
                        alternatives: [
                            makeAlternative('alt1', 'Alt 1', [makeClip('c1')]),
                            makeAlternative('alt2', 'Alt 2', [makeClip('c2')]),
                        ],
                        activeAlternativeId: 'alt1',
                        clips: [makeClip('c1')],
                        retiredClips,
                    },
                },
            });

            expect(handleRestoreTrackAlternativeState.isNoop?.(makeAction(matchingRetired))).toBe(true);

            // MIDI notes differ
            midiStore.set({
                probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
                notesByClipId: { c2: [{ ...note, pitch: 64 }] },
                ccByClipId: {},
                pitchBendByClipId: {},
            });
            expect(handleRestoreTrackAlternativeState.isNoop?.(makeAction(matchingRetired))).toBe(false);
            midiStore.set({
                probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
                notesByClipId: { c2: [note] },
                ccByClipId: {},
                pitchBendByClipId: {},
            });

            // Automation lane content differs
            automationStore.set({ lanes: [{ ...clipLane, visible: false }] });
            expect(handleRestoreTrackAlternativeState.isNoop?.(makeAction(matchingRetired))).toBe(false);

            // Automation lane index differs
            automationStore.set({ lanes: [{ ...clipLane, id: 'lane-other', clipId: 'c1' }, clipLane] });
            expect(handleRestoreTrackAlternativeState.isNoop?.(makeAction(matchingRetired))).toBe(false);
            automationStore.set({ lanes: [clipLane] });

            // Take lane content differs
            takeLaneStore.set({
                lanes: [{ ...takeLane, takes: [{ ...takeLane.takes[0]!, endBeat: 4 }] }],
            });
            expect(handleRestoreTrackAlternativeState.isNoop?.(makeAction(matchingRetired))).toBe(false);

            // Take lane index differs
            takeLaneStore.set({
                lanes: [{ ...takeLane, id: 'takes-other', trackId: 't2', takes: [], activeCompRegions: [] }, takeLane],
            });
            expect(handleRestoreTrackAlternativeState.isNoop?.(makeAction(matchingRetired))).toBe(false);
        });
    });

    it('preserves a 3rd surviving alternative during active-switch restore', () => {
        const alt3Live = makeAlternative('alt3', 'Alt 3 Peer Renamed', [makeClip('c3-peer')]);
        const liveTrack = makeTrack({
            clips: [makeClip('c1')],
            alternatives: [
                makeAlternative('alt1', 'Alt 1', [makeClip('c1')]),
                makeAlternative('alt2', 'Alt 2', [makeClip('c2')]),
                alt3Live,
            ],
        });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [liveTrack] });

        const result = handleRestoreTrackAlternativeState.execute({
            type: 'restoreTrackAlternativeState',
            payload: {
                trackId: 't1',
                expected: {
                    alternatives: [
                        makeAlternative('alt1', 'Alt 1', [makeClip('c1')]),
                        makeAlternative('alt2', 'Alt 2', [makeClip('c2')]),
                        makeAlternative('alt3', 'Alt 3', [makeClip('c3')]),
                    ],
                    activeAlternativeId: 'alt1',
                    clips: [makeClip('c1')],
                },
                replacement: {
                    alternatives: [
                        makeAlternative('alt1', 'Alt 1', [makeClip('c1')]),
                        makeAlternative('alt2', 'Alt 2', [makeClip('c2')]),
                        makeAlternative('alt3', 'Alt 3', [makeClip('c3')]),
                    ],
                    activeAlternativeId: 'alt2',
                    clips: [makeClip('c2')],
                },
            },
        });

        expect(result).toEqual({ status: 'written' });
        const updatedTrack = mocks.setTrackStoreState.mock.calls[0]?.[0].tracks[0];
        expect(updatedTrack.alternatives[2]).toBe(alt3Live);
    });

    it.each([
        [
            'active-switch gain',
            () => {
                const base = makeClip('c1');
                return { base, live: { ...base, gain: 0.25 } };
            },
        ],
        [
            'active-switch startBeat',
            () => {
                const base = makeClip('c1');
                return { base, live: { ...base, startBeat: 2 } };
            },
        ],
        [
            'active-switch overrides',
            () => {
                const base = makeClip('c1');
                return { base, live: { ...base, overrides: { gain: true } } };
            },
        ],
        [
            'active-switch non-default kneadState',
            () => {
                const kneadState = {
                    blobs: [
                        {
                            id: 'blob-1',
                            startTime: 0,
                            endTime: 1,
                            pitchCenterCents: 15,
                            pitchCurveCents: [0, 15],
                            voicedConfidence: 0.9,
                        },
                    ],
                    retuneSpeedMs: 50,
                    humanizePercent: 0,
                    formantPreserve: true,
                };
                const base = { ...makeClip('c1'), kneadState };
                return { base, live: { ...base, kneadState: { ...kneadState, retuneSpeedMs: 40 } } };
            },
        ],
    ] as const)('conflicts and writes nothing on %s divergence', (_label, createPair) => {
        const { base: baseClip, live: liveClip } = createPair();
        const liveTrack = makeTrack({ clips: [liveClip] });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [liveTrack] });

        const result = handleRestoreTrackAlternativeState.execute({
            type: 'restoreTrackAlternativeState',
            payload: {
                trackId: 't1',
                expected: {
                    alternatives: [{ id: 'alt1' }, { id: 'alt2' }],
                    activeAlternativeId: 'alt1',
                    clips: [baseClip],
                },
                replacement: {
                    alternatives: [
                        makeAlternative('alt1', 'Alt 1', [baseClip]),
                        makeAlternative('alt2', 'Alt 2', [makeClip('c2')]),
                    ],
                    activeAlternativeId: 'alt2',
                    clips: [makeClip('c2')],
                },
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it.each([
        [
            'gain',
            () => {
                const base = makeClip('c2');
                return { base, live: { ...base, gain: 0.25 } };
            },
        ],
        [
            'startBeat',
            () => {
                const base = makeClip('c2');
                return { base, live: { ...base, startBeat: 2 } };
            },
        ],
        [
            'overrides',
            () => {
                const base = makeClip('c2');
                return { base, live: { ...base, overrides: { gain: true } } };
            },
        ],
        [
            'non-default kneadState',
            () => {
                const kneadState = {
                    blobs: [
                        {
                            id: 'blob-1',
                            startTime: 0,
                            endTime: 1,
                            pitchCenterCents: 15,
                            pitchCurveCents: [0, 15],
                            voicedConfidence: 0.9,
                        },
                    ],
                    retuneSpeedMs: 50,
                    humanizePercent: 0,
                    formantPreserve: true,
                };
                const base = { ...makeClip('c2'), kneadState };
                return { base, live: { ...base, kneadState: { ...kneadState, retuneSpeedMs: 40 } } };
            },
        ],
    ] as const)('inactive removal (redo) conflicts when removed alternative clip %s diverged', (_label, createPair) => {
        const { base: baseAlt2Clip, live: liveAlt2Clip } = createPair();
        const liveTrack = makeTrack({
            alternatives: [
                makeAlternative('alt1', 'Alt 1', [makeClip('c1')]),
                makeAlternative('alt2', 'Alt 2', [liveAlt2Clip]),
            ],
        });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [liveTrack] });

        const result = handleRestoreTrackAlternativeState.execute({
            type: 'restoreTrackAlternativeState',
            payload: {
                trackId: 't1',
                expected: {
                    alternatives: [
                        makeAlternative('alt1', 'Alt 1', [makeClip('c1')]),
                        makeAlternative('alt2', 'Alt 2', [baseAlt2Clip]),
                    ],
                    activeAlternativeId: 'alt1',
                    clips: [makeClip('c1')],
                },
                replacement: {
                    alternatives: [makeAlternative('alt1', 'Alt 1', [makeClip('c1')])],
                    activeAlternativeId: 'alt1',
                    clips: [makeClip('c1')],
                },
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it.each([
        [
            'promoted alternative name diverged',
            [
                makeAlternative('alt1', 'Alt 1', [makeClip('c1')]),
                makeAlternative('alt2', 'Alt 2 Peer Renamed', [makeClip('c2')]),
            ],
        ],
        [
            'promoted alternative clip gain diverged',
            [
                makeAlternative('alt1', 'Alt 1', [makeClip('c1')]),
                makeAlternative('alt2', 'Alt 2', [{ ...makeClip('c2'), gain: 0.4 }]),
            ],
        ],
        [
            'demoted active alternative name diverged',
            [
                makeAlternative('alt1', 'Alt 1 Peer Renamed', [makeClip('c1')]),
                makeAlternative('alt2', 'Alt 2', [makeClip('c2')]),
            ],
        ],
        [
            'demoted active alternative clip startBeat diverged',
            [
                makeAlternative('alt1', 'Alt 1', [{ ...makeClip('c1'), startBeat: 3 }]),
                makeAlternative('alt2', 'Alt 2', [makeClip('c2')]),
            ],
        ],
    ] as const)('active-switch restore conflicts when %s', (_label, liveAlternatives) => {
        const liveTrack = makeTrack({
            clips: [makeClip('c1')],
            alternatives: liveAlternatives,
        });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [liveTrack] });

        const result = handleRestoreTrackAlternativeState.execute({
            type: 'restoreTrackAlternativeState',
            payload: {
                trackId: 't1',
                expected: {
                    alternatives: [
                        makeAlternative('alt1', 'Alt 1', [makeClip('c1')]),
                        makeAlternative('alt2', 'Alt 2', [makeClip('c2')]),
                    ],
                    activeAlternativeId: 'alt1',
                    clips: [makeClip('c1')],
                },
                replacement: {
                    alternatives: [
                        makeAlternative('alt1', 'Alt 1', [makeClip('c1')]),
                        makeAlternative('alt2', 'Alt 2', [makeClip('c2')]),
                    ],
                    activeAlternativeId: 'alt2',
                    clips: [makeClip('c2')],
                },
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it('active-switch restore preserves isInlineEditing, default kneadState, and live name on demoted active alternative', () => {
        const defaultKneadState = { blobs: [], retuneSpeedMs: 50, humanizePercent: 0, formantPreserve: true };
        const liveClip = { ...makeClip('c1'), isInlineEditing: true, kneadState: defaultKneadState };
        const liveTrack = makeTrack({
            clips: [liveClip],
            alternatives: [
                makeAlternative('alt1', 'Alt 1 Live Name', [makeClip('c1')]),
                makeAlternative('alt2', 'Alt 2', [makeClip('c2')]),
            ],
        });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [liveTrack] });

        const result = handleRestoreTrackAlternativeState.execute({
            type: 'restoreTrackAlternativeState',
            payload: {
                trackId: 't1',
                expected: {
                    alternatives: [{ id: 'alt1' }, { id: 'alt2' }],
                    activeAlternativeId: 'alt1',
                    clips: [makeClip('c1')],
                },
                replacement: {
                    alternatives: [
                        makeAlternative('alt1', 'Alt 1', [makeClip('c1')]),
                        makeAlternative('alt2', 'Alt 2', [makeClip('c2')]),
                    ],
                    activeAlternativeId: 'alt2',
                    clips: [makeClip('c2')],
                },
            },
        });

        expect(result).toEqual({ status: 'written' });
        const updatedTrack = mocks.setTrackStoreState.mock.calls[0]?.[0].tracks[0];
        expect(updatedTrack.alternatives[0].name).toBe('Alt 1 Live Name');
        expect(updatedTrack.alternatives[0].clips[0]).toEqual(liveClip);
    });

    it.each([
        [
            'an alternative holds a clip of another track',
            {
                alternatives: [
                    makeAlternative('alt1', 'Alt 1', [makeClip('c1')]),
                    makeAlternative('alt2', 'Alt 2', [makeClip('c2', 't2')]),
                ],
                clips: [makeClip('c1')],
            },
        ],
        [
            'the live clips hold a clip of another track',
            {
                alternatives: [
                    makeAlternative('alt1', 'Alt 1', [makeClip('c1')]),
                    makeAlternative('alt2', 'Alt 2', [makeClip('c2')]),
                ],
                clips: [makeClip('c1', 't2')],
            },
        ],
    ])('conflicts and writes nothing when %s', (_label, replacement) => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [makeTrack()] });

        const result = handleRestoreTrackAlternativeState.execute({
            type: 'restoreTrackAlternativeState',
            payload: {
                trackId: 't1',
                expected: {
                    alternatives: [{ id: 'alt1' }, { id: 'alt2' }],
                    activeAlternativeId: 'alt1',
                    clips: [],
                },
                replacement: { ...replacement, activeAlternativeId: 'alt1' },
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it('refuses, writing nothing, a payload whose retired-clip rows ride on only one side', () => {
        const liveTrack = makeTrack();
        mocks.getTrackStoreState.mockReturnValue({ tracks: [liveTrack] });

        const result = handleRestoreTrackAlternativeState.execute({
            type: 'restoreTrackAlternativeState',
            payload: {
                trackId: 't1',
                expected: {
                    alternatives: [{ id: 'alt1' }, { id: 'alt2' }],
                    activeAlternativeId: 'alt1',
                    clips: [],
                },
                replacement: {
                    alternatives: [makeAlternative('alt1', 'Alt 1', [makeClip('c1')])],
                    activeAlternativeId: 'alt1',
                    clips: liveTrack.clips,
                    retiredClips: {
                        clipIds: ['c2'],
                        midiNotesByClipId: {},
                        midiCcByClipId: {},
                        midiPitchBendByClipId: {},
                        clipSatellites: [],
                        clipAutomationLanes: [],
                        takeLaneIds: [],
                        takeLanes: [],
                    },
                },
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });
});
