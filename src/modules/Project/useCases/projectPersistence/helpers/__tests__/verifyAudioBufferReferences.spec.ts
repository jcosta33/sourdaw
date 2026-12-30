import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const notifyUser = vi.fn();

const trackStoreMock = vi.hoisted(() => ({
    subscribe: () => () => undefined,
    value: null as unknown,
}));

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    trackStore: trackStoreMock,
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getCachedAudioBuffer: vi.fn(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: (...args: unknown[]) => notifyUser(...args),
}));

import { type Clip, type Track, type TrackStoreState } from '#/modules/Arrangement/stores';
import { getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import { committedLoopStationStore } from '#/modules/SessionLauncher/stores';

import { committedLoopSlotsPort } from '../../../../ports/committedLoopSlotsPort';
import { defaultMissingMediaStoreState, missingMediaStore } from '../../../../stores/missingMediaStore';
import { verifyAudioBufferReferences } from '../verifyAudioBufferReferences';

function makeClip(overrides: Partial<Clip>): Clip {
    return {
        id: 'clip',
        trackId: 'track',
        name: 'Clip',
        startBeat: 0,
        endBeat: 1,
        type: 'audio',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#fff',
        locked: false,
        muted: false,
        ...overrides,
    };
}

function makeTrack(overrides: Partial<Track>): Track {
    return {
        id: 'track',
        name: 'Track',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#fff',
        clips: [],
        devices: [],
        sends: [],
        midiFx: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        ...overrides,
    };
}

function makeTrackState(tracks: Track[]): TrackStoreState {
    return { tracks, selectedTrackId: null };
}

describe('verifyAudioBufferReferences', () => {
    beforeEach(() => {
        committedLoopSlotsPort.configure({
            read: () => committedLoopStationStore.value?.slots ?? [],
            subscribe: (refresh) => committedLoopStationStore.subscribe(refresh),
        });
        notifyUser.mockClear();
        vi.mocked(getCachedAudioBuffer).mockReset();
        trackStoreMock.value = null;
        // Every case in this file writes the real store; reset it here rather
        // than relying on declaration order to keep the outer cases clean.
        missingMediaStore.set(structuredClone(defaultMissingMediaStoreState));
    });

    afterEach(() => {
        missingMediaStore.set(structuredClone(defaultMissingMediaStoreState));
    });

    it('should not notify when track state is null', () => {
        verifyAudioBufferReferences();
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('should not notify when all referenced audio buffers exist', () => {
        const cached_buffer: AudioBuffer = {
            copyFromChannel: vi.fn(),
            copyToChannel: vi.fn(),
            duration: 1,
            getChannelData: vi.fn(() => new Float32Array(1)),
            length: 1,
            numberOfChannels: 1,
            sampleRate: 48000,
        };
        vi.mocked(getCachedAudioBuffer).mockReturnValue(cached_buffer);
        trackStoreMock.value = makeTrackState([
            makeTrack({ clips: [makeClip({ name: 'ok', audioBufferId: 'buf-1' })] }),
        ]);

        verifyAudioBufferReferences();

        expect(getCachedAudioBuffer).toHaveBeenCalledWith({ bufferId: 'buf-1' });
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('should notify with clip names when an audio clip references a missing buffer', () => {
        vi.mocked(getCachedAudioBuffer).mockReturnValue(null);
        trackStoreMock.value = makeTrackState([
            makeTrack({ clips: [makeClip({ name: 'missing-clip', audioBufferId: 'gone' })] }),
        ]);

        verifyAudioBufferReferences();

        expect(getCachedAudioBuffer).toHaveBeenCalledWith({ bufferId: 'gone' });
        expect(notifyUser).toHaveBeenCalledTimes(1);
        expect(notifyUser).toHaveBeenCalledWith(expect.stringMatching(/missing-clip/), 'warning');
    });

    it('should notify with frozen track names when a frozen track references a missing buffer', () => {
        vi.mocked(getCachedAudioBuffer).mockReturnValue(null);
        trackStoreMock.value = makeTrackState([
            makeTrack({
                name: 'Frozen Piano',
                freezeState: { status: 'frozen', frozenBufferId: 'frozen-gone' },
            }),
        ]);

        verifyAudioBufferReferences();

        expect(getCachedAudioBuffer).toHaveBeenCalledWith({ bufferId: 'frozen-gone' });
        expect(notifyUser).toHaveBeenCalledTimes(1);
        expect(notifyUser).toHaveBeenCalledWith(expect.stringMatching(/Frozen track Frozen Piano/), 'warning');
    });

    it('should summarize when more than three clips are missing buffers', () => {
        vi.mocked(getCachedAudioBuffer).mockReturnValue(null);
        trackStoreMock.value = makeTrackState([
            makeTrack({
                clips: [
                    makeClip({ id: 'clip-a', name: 'a', audioBufferId: '1' }),
                    makeClip({ id: 'clip-b', name: 'b', audioBufferId: '2' }),
                    makeClip({ id: 'clip-c', name: 'c', audioBufferId: '3' }),
                    makeClip({ id: 'clip-d', name: 'd', audioBufferId: '4' }),
                ],
            }),
        ]);

        verifyAudioBufferReferences();

        expect(notifyUser).toHaveBeenCalledWith(expect.stringMatching(/and 1 more/), 'warning');
    });

    describe('durable record', () => {
        it('records the clip id so a relink has a target, alongside the owning track', () => {
            vi.mocked(getCachedAudioBuffer).mockReturnValue(null);
            trackStoreMock.value = makeTrackState([
                makeTrack({
                    id: 'track-7',
                    name: 'Guitars',
                    clips: [makeClip({ id: 'clip-9', name: 'Lost Take', audioBufferId: 'gone' })],
                }),
            ]);

            verifyAudioBufferReferences();

            expect(missingMediaStore.value?.items).toEqual([
                {
                    bufferId: 'gone',
                    clipId: 'clip-9',
                    kind: 'clip',
                    label: 'Lost Take',
                    trackId: 'track-7',
                    trackName: 'Guitars',
                },
            ]);
        });

        it('records and announces missing audio held by an inactive alternative', () => {
            vi.mocked(getCachedAudioBuffer).mockReturnValue(null);
            trackStoreMock.value = makeTrackState([
                makeTrack({
                    id: 'track-vocals',
                    name: 'Vocals',
                    activeAlternativeId: 'take-active',
                    clips: [],
                    alternatives: [
                        { id: 'take-active', name: 'Take 1', clips: [] },
                        {
                            id: 'take-inactive',
                            name: 'Take 2',
                            clips: [
                                makeClip({
                                    id: 'clip-inactive',
                                    name: 'Lost second take',
                                    audioBufferId: 'inactive-gone',
                                }),
                            ],
                        },
                    ],
                }),
            ]);

            verifyAudioBufferReferences();

            expect(missingMediaStore.value?.items).toEqual([
                {
                    bufferId: 'inactive-gone',
                    clipId: 'clip-inactive',
                    kind: 'clip',
                    label: 'Lost second take',
                    trackId: 'track-vocals',
                    trackName: 'Vocals',
                },
            ]);
            expect(notifyUser).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/Lost second take/), 'warning');
        });

        it('keeps one row per held reference without reading the stale active snapshot', () => {
            const cachedBuffer: AudioBuffer = {
                copyFromChannel: vi.fn(),
                copyToChannel: vi.fn(),
                duration: 1,
                getChannelData: vi.fn(() => new Float32Array(1)),
                length: 1,
                numberOfChannels: 1,
                sampleRate: 48_000,
            };
            vi.mocked(getCachedAudioBuffer).mockImplementation(({ bufferId }) =>
                bufferId === 'present' ? cachedBuffer : null
            );
            trackStoreMock.value = makeTrackState([
                makeTrack({
                    activeAlternativeId: 'take-active',
                    clips: [makeClip({ id: 'clip-active', name: 'Current take', audioBufferId: 'shared' })],
                    alternatives: [
                        {
                            id: 'take-active',
                            name: 'Take 1',
                            clips: [
                                makeClip({
                                    id: 'clip-deleted',
                                    name: 'Deleted stale take',
                                    audioBufferId: 'stale-gone',
                                }),
                            ],
                        },
                        {
                            id: 'take-inactive',
                            name: 'Take 2',
                            clips: [
                                makeClip({ id: 'clip-inactive', name: 'Other take', audioBufferId: 'shared' }),
                                makeClip({ id: 'clip-present', name: 'Present take', audioBufferId: 'present' }),
                                makeClip({
                                    id: 'clip-midi',
                                    name: 'MIDI take',
                                    type: 'midi',
                                    audioBufferId: 'midi-gone',
                                }),
                                makeClip({ id: 'clip-without-buffer', name: 'No buffer', audioBufferId: undefined }),
                            ],
                        },
                    ],
                }),
            ]);

            verifyAudioBufferReferences();

            expect(missingMediaStore.value?.items).toEqual([
                expect.objectContaining({ bufferId: 'shared', clipId: 'clip-active', label: 'Current take' }),
                expect.objectContaining({ bufferId: 'shared', clipId: 'clip-inactive', label: 'Other take' }),
            ]);
            expect(getCachedAudioBuffer).not.toHaveBeenCalledWith({ bufferId: 'stale-gone' });
            expect(getCachedAudioBuffer).not.toHaveBeenCalledWith({ bufferId: 'midi-gone' });
        });

        it('marks a frozen track with no clip id, because it has no relink target', () => {
            vi.mocked(getCachedAudioBuffer).mockReturnValue(null);
            trackStoreMock.value = makeTrackState([
                makeTrack({
                    id: 'track-3',
                    name: 'Pad',
                    freezeState: { status: 'frozen', frozenBufferId: 'frozen-gone' },
                }),
            ]);

            verifyAudioBufferReferences();

            const item = missingMediaStore.value?.items[0];
            expect(item?.kind).toBe('frozenTrack');
            expect(item?.clipId).toBeUndefined();
            expect(item?.bufferId).toBe('frozen-gone');
        });

        it('clears a prior record when a later scan resolves everything', () => {
            missingMediaStore.set({
                items: [
                    {
                        bufferId: 'stale',
                        clipId: 'stale-clip',
                        kind: 'clip',
                        label: 'Stale',
                        trackId: 'stale-track',
                        trackName: 'Stale',
                    },
                ],
            });
            vi.mocked(getCachedAudioBuffer).mockReturnValue({
                copyFromChannel: vi.fn(),
                copyToChannel: vi.fn(),
                duration: 1,
                getChannelData: vi.fn(() => new Float32Array(1)),
                length: 1,
                numberOfChannels: 1,
                sampleRate: 48_000,
            });
            trackStoreMock.value = makeTrackState([
                makeTrack({ clips: [makeClip({ name: 'ok', audioBufferId: 'buf-1' })] }),
            ]);

            verifyAudioBufferReferences();

            expect(missingMediaStore.value?.items).toEqual([]);
        });

        it('records one entry per reference when clips share a source buffer', () => {
            vi.mocked(getCachedAudioBuffer).mockReturnValue(null);
            trackStoreMock.value = makeTrackState([
                makeTrack({
                    id: 'track-1',
                    name: 'Guitars',
                    clips: [
                        makeClip({ id: 'clip-left', name: 'Take', audioBufferId: 'shared' }),
                        makeClip({ id: 'clip-right', name: 'Take', audioBufferId: 'shared' }),
                    ],
                }),
            ]);

            verifyAudioBufferReferences();

            const items = missingMediaStore.value?.items ?? [];
            expect(items.map((item) => item.clipId)).toEqual(['clip-left', 'clip-right']);
            expect(new Set(items.map((item) => item.bufferId))).toEqual(new Set(['shared']));
        });

        it('clears a prior record when there is no track state to make a claim about', () => {
            missingMediaStore.set({
                items: [
                    {
                        bufferId: 'stale',
                        clipId: 'stale-clip',
                        kind: 'clip',
                        label: 'Stale',
                        trackId: 'stale-track',
                        trackName: 'Stale',
                    },
                ],
            });
            trackStoreMock.value = null;

            verifyAudioBufferReferences();

            expect(missingMediaStore.value?.items).toEqual([]);
            expect(notifyUser).not.toHaveBeenCalled();
        });
    });
});
