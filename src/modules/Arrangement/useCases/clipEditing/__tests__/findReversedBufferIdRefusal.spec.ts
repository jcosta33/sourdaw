import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cacheAudioBuffer, clearCachedAudioBuffers } from '#/modules/AudioEngine/useCases';
import { undoHistoryStore } from '#/modules/Command/stores';
import { arrangementStore, defaultArrangementId, type ArrangementStoreState } from '#/modules/Project/stores';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type TrackStoreState } from '../../../stores/trackStore';
import { findReversedBufferIdRefusal } from '../findReversedBufferIdRefusal';

type ArrangementSnapshot = ArrangementStoreState['arrangements'][number];
type TakeLaneRow = NonNullable<ArrangementSnapshot['takeLanes']>['lanes'][number];
type TakeWithBufferId = TakeLaneRow['takes'][number] & { audioBufferId: string };

function createFakeBuffer(): AudioBuffer {
    const channel = new Float32Array(8);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- buffer cache stores AudioBuffer instances
    return {
        length: 8,
        sampleRate: 48_000,
        numberOfChannels: 1,
        duration: 8 / 48_000,
        getChannelData: () => channel,
    } as unknown as AudioBuffer;
}

function createEmptyArrangement(
    id: string,
    name: string,
    overrides?: Partial<ArrangementSnapshot>
): ArrangementSnapshot {
    return {
        id,
        name,
        tracks: { tracks: [], selectedTrackId: null },
        automation: { lanes: [] },
        midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
        ...overrides,
    };
}

function resetStores(): void {
    clearCachedAudioBuffers();
    undoHistoryStore.set({ past: [], future: [] });
    arrangementStore.set({
        arrangements: [createEmptyArrangement(defaultArrangementId, 'Arrangement 1')],
        activeArrangementId: defaultArrangementId,
    });
}

describe('findReversedBufferIdRefusal', () => {
    beforeEach(() => {
        vi.stubGlobal('navigator', {
            ...navigator,
            locks: {
                request: (_name: string, _options: LockOptions, task: () => unknown) => Promise.resolve(task()),
            },
        });
        resetStores();
    });

    afterEach(() => {
        resetStores();
        vi.unstubAllGlobals();
    });

    it('returns null when reversedBufferId is undefined or free across all live and inactive owners', () => {
        const trackState: TrackStoreState = {
            tracks: [
                TrackDummy.create({
                    id: 'track-1',
                    clips: [ClipDummy.create({ id: 'c1', audioBufferId: 'active-clip-buf' })],
                }),
            ],
            selectedTrackId: null,
            ghostClips: [],
        };
        arrangementStore.set({
            activeArrangementId: 'arr-active',
            arrangements: [
                createEmptyArrangement('arr-active', 'Active'),
                createEmptyArrangement('arr-inactive', 'Inactive', {
                    tracks: {
                        tracks: [
                            TrackDummy.create({
                                id: 'inactive-track',
                                clips: [ClipDummy.create({ id: 'ic1', audioBufferId: 'inactive-clip-buf' })],
                            }),
                        ],
                        selectedTrackId: null,
                    },
                }),
            ],
        });

        expect(findReversedBufferIdRefusal(undefined, trackState)).toBeNull();
        expect(findReversedBufferIdRefusal('fresh-reversed-id', trackState)).toBeNull();
    });

    it.each(['', '   '])('refuses blank or whitespace-only reversedBufferId %j', (id) => {
        expect(findReversedBufferIdRefusal(id, null)).toBe('The reversed buffer ID must not be blank');
    });

    it('refuses a reversedBufferId present in the audio cache', () => {
        cacheAudioBuffer({ buffer: createFakeBuffer(), bufferId: 'cached-buf' });

        expect(findReversedBufferIdRefusal('cached-buf', null)).toBe(
            'Audio buffer "cached-buf" already exists, so it cannot hold the reversed audio'
        );
    });

    it.each([
        [
            'active clip',
            'active-clip-buf',
            {
                tracks: [
                    TrackDummy.create({
                        id: 'track-1',
                        clips: [ClipDummy.create({ id: 'c1', audioBufferId: 'active-clip-buf' })],
                    }),
                ],
                selectedTrackId: null,
                ghostClips: [],
            },
        ],
        [
            'active track alternative clip',
            'active-alt-buf',
            {
                tracks: [
                    TrackDummy.create({
                        id: 'track-1',
                        clips: [],
                        alternatives: [
                            {
                                id: 'alt-2',
                                name: 'Alt 2',
                                clips: [ClipDummy.create({ id: 'c2', audioBufferId: 'active-alt-buf' })],
                            },
                        ],
                    }),
                ],
                selectedTrackId: null,
                ghostClips: [],
            },
        ],
    ])('refuses a reversedBufferId held by an %s in trackState', (_label, bufferId, trackState) => {
        expect(findReversedBufferIdRefusal(bufferId, trackState)).toBe(
            `Audio buffer "${bufferId}" already exists, so it cannot hold the reversed audio`
        );
    });

    it('refuses a reversedBufferId referenced in undoHistoryStore', () => {
        undoHistoryStore.set({
            past: [
                {
                    id: 'earlier-reverse',
                    label: 'Reverse clip',
                    timestamp: 0,
                    source: 'manual',
                    kind: 'action',
                    action: { type: 'reverseClip', payload: { clipId: 'other', reversedBufferId: 'history-buf' } },
                    inverseAction: {
                        type: 'restoreReversedClip',
                        payload: {
                            clipId: 'other',
                            expectedAudioBufferId: 'history-buf',
                            audioBufferId: 'original-buf',
                            name: 'Other',
                        },
                    },
                    redoAction: {
                        type: 'restoreReversedClip',
                        payload: {
                            clipId: 'other',
                            expectedAudioBufferId: 'original-buf',
                            audioBufferId: 'history-buf',
                            name: 'Other (reversed)',
                        },
                    },
                },
            ],
            future: [],
        });

        expect(findReversedBufferIdRefusal('history-buf', null)).toBe(
            'Audio buffer "history-buf" already exists, so it cannot hold the reversed audio'
        );
    });

    it('refuses a reversedBufferId held by an inactive arrangement clip when absent from cache and active trackState', () => {
        arrangementStore.set({
            activeArrangementId: 'arr-active',
            arrangements: [
                createEmptyArrangement('arr-active', 'Active'),
                createEmptyArrangement('arr-inactive', 'Verse Sketch', {
                    tracks: {
                        tracks: [
                            TrackDummy.create({
                                id: 't-inactive',
                                clips: [ClipDummy.create({ id: 'ic1', audioBufferId: 'inactive-clip-only' })],
                            }),
                        ],
                        selectedTrackId: null,
                    },
                }),
            ],
        });

        expect(
            findReversedBufferIdRefusal('inactive-clip-only', { tracks: [], selectedTrackId: null, ghostClips: [] })
        ).toBe('Audio buffer "inactive-clip-only" already exists, so it cannot hold the reversed audio');
    });

    it('refuses a reversedBufferId held by an inactive arrangement track alternative when absent from cache and active trackState', () => {
        arrangementStore.set({
            activeArrangementId: 'arr-active',
            arrangements: [
                createEmptyArrangement('arr-active', 'Active'),
                createEmptyArrangement('arr-inactive', 'Verse Sketch', {
                    tracks: {
                        tracks: [
                            TrackDummy.create({
                                id: 't-inactive',
                                clips: [],
                                alternatives: [
                                    {
                                        id: 'alt-inactive',
                                        name: 'Alt Inactive',
                                        clips: [ClipDummy.create({ id: 'ia1', audioBufferId: 'inactive-alt-only' })],
                                    },
                                ],
                            }),
                        ],
                        selectedTrackId: null,
                    },
                }),
            ],
        });

        expect(
            findReversedBufferIdRefusal('inactive-alt-only', { tracks: [], selectedTrackId: null, ghostClips: [] })
        ).toBe('Audio buffer "inactive-alt-only" already exists, so it cannot hold the reversed audio');
    });

    it('refuses a reversedBufferId held inside an inactive arrangement takeLanes when absent from cache and active trackState', () => {
        const takeWithBuffer: TakeWithBufferId = {
            id: 'take-1',
            clipId: 'clip-1',
            name: 'Take 1',
            startBeat: 0,
            endBeat: 4,
            selected: false,
            audioBufferId: 'inactive-take-only',
        };
        arrangementStore.set({
            activeArrangementId: 'arr-active',
            arrangements: [
                createEmptyArrangement('arr-active', 'Active'),
                createEmptyArrangement('arr-inactive', 'Verse Sketch', {
                    takeLanes: {
                        lanes: [
                            {
                                id: 'lane-1',
                                trackId: 't-inactive',
                                takes: [takeWithBuffer],
                                activeCompRegions: [],
                            },
                        ],
                    },
                }),
            ],
        });

        expect(
            findReversedBufferIdRefusal('inactive-take-only', { tracks: [], selectedTrackId: null, ghostClips: [] })
        ).toBe('Audio buffer "inactive-take-only" already exists, so it cannot hold the reversed audio');
    });

    it('does not refuse a buffer id present only in the active arrangement stale snapshot', () => {
        arrangementStore.set({
            activeArrangementId: 'arr-active',
            arrangements: [
                createEmptyArrangement('arr-active', 'Active', {
                    tracks: {
                        tracks: [
                            TrackDummy.create({
                                id: 't-stale',
                                clips: [ClipDummy.create({ id: 'stale-clip', audioBufferId: 'stale-active-snapshot' })],
                            }),
                        ],
                        selectedTrackId: null,
                    },
                }),
                createEmptyArrangement('arr-inactive', 'Inactive'),
            ],
        });

        expect(
            findReversedBufferIdRefusal('stale-active-snapshot', { tracks: [], selectedTrackId: null, ghostClips: [] })
        ).toBeNull();
    });
});
