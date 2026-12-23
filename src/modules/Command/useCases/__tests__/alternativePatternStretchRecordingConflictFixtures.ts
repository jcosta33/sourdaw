import { expect } from 'vitest';

import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, takeLaneStore, trackStore, type Track } from '#/modules/Arrangement/stores';
import { addClip, createTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    mutateCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
} from '#/modules/CrdtDocument/useCases';
import { LEGACY_MIDI_PROBABILITY_SEED, midiStore } from '#/modules/MIDI/stores';
import { type AppAction } from '#/utils/handlerContract';

import { getCommandHandler } from '../getCommandHandler';

import { type Slice1DivergedFixture } from './drumPreviewBranchConflictFixtures';

type RootWithTracks = { tracks: { tracks: Track[] } };

function resetTrackRoot(): void {
    flushAutomergeStorageWrites();
    configureAutomergeStoragePort(null);
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    takeLaneStore.hydrate();
    midiStore.hydrate();
    takeLaneStore.set({ lanes: [] });
    midiStore.set({
        probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
        notesByClipId: {},
        ccByClipId: {},
        pitchBendByClipId: {},
    });
}

function seedTrackWithTwoAlternatives(trackId = 'alt-track') {
    resetTrackRoot();
    const baseTrack = createTrack({ id: trackId, name: 'Alt Track', kind: 'midi', withoutDefaultDevice: true });
    const track: Track = {
        ...baseTrack,
        activeAlternativeId: 'alt-1',
        clips: [],
        alternatives: [
            { id: 'alt-1', name: 'Main', clips: [] },
            { id: 'alt-2', name: 'Alt 2', clips: [] },
            { id: 'alt-3', name: 'Alt 3', clips: [] },
        ],
    };
    setTrackStoreState({ ...defaultTrackState, tracks: [track], selectedTrackId: trackId });
    flushAutomergeStorageWrites();
    return track;
}

function snapshotRefusalGuards() {
    const raw = JSON.stringify(getCrdtDoc('root'));
    const tracks = structuredClone(trackStore.value);
    const midi = structuredClone(midiStore.value);
    return () => {
        expect(JSON.stringify(getCrdtDoc('root'))).toBe(raw);
        expect(trackStore.value).toEqual(tracks);
        expect(midiStore.value).toEqual(midi);
    };
}

function seedClipTrack(options: {
    trackId?: string;
    clipId?: string;
    kind?: 'audio' | 'midi';
    parentClipId?: string;
    overrides?: Record<string, boolean>;
    stretchMode?: 'off' | 'repitch' | 'timestretch';
    stretchRatio?: number;
}) {
    resetTrackRoot();
    const trackId = options.trackId ?? 'stretch-track';
    const clipId = options.clipId ?? 'stretch-clip';
    const kind = options.kind ?? 'audio';
    setTrackStoreState({
        ...defaultTrackState,
        tracks: [createTrack({ id: trackId, name: 'Clip Track', kind, withoutDefaultDevice: true })],
        selectedTrackId: trackId,
    });
    const clipInput: Parameters<typeof addClip>[0] = {
        id: clipId,
        trackId,
        name: 'Source',
        startBeat: 0,
        endBeat: 4,
        type: kind,
    };
    if (kind === 'audio') {
        clipInput.audioBufferId = 'buf-1';
    }
    if (options.stretchMode !== undefined) {
        clipInput.stretchMode = options.stretchMode;
    }
    if (options.stretchRatio !== undefined) {
        clipInput.stretchRatio = options.stretchRatio;
    }
    const added = addClip(clipInput);
    if (!added) {
        throw new Error(`Expected clip ${clipId} to be added`);
    }
    if (options.parentClipId !== undefined || options.overrides !== undefined) {
        flushAutomergeStorageWrites();
        mutateCrdtDoc<RootWithTracks>({
            id: 'root',
            changeFn: (doc) => {
                const clip = doc.tracks.tracks[0]?.clips.find((candidate) => candidate.id === clipId);
                if (!clip) {
                    return;
                }
                if (options.parentClipId !== undefined) {
                    clip.parentClipId = options.parentClipId;
                }
                if (options.overrides !== undefined) {
                    clip.overrides = structuredClone(options.overrides);
                }
            },
        });
        trackStore.hydrate();
    }
    flushAutomergeStorageWrites();
    return added;
}

function makeTrackAlternativeFixtures(): readonly Slice1DivergedFixture[] {
    let verify: (() => void) | undefined;
    const withCleanup = (fixture: Omit<Slice1DivergedFixture, 'verifyRefusalNonEffects' | 'cleanup'>) => ({
        ...fixture,
        verifyRefusalNonEffects: () => verify?.(),
        cleanup: () => {
            verify = undefined;
            removeCrdtDoc('root');
            trackStore.set({ ...defaultTrackState, tracks: [] });
        },
    });

    return [
        withCleanup({
            title: 'createTrackAlternative refuses when expectedActiveAlternativeId diverges',
            actionType: 'createTrackAlternative',
            createDivergedAction: () => {
                seedTrackWithTwoAlternatives();
                mutateCrdtDoc<RootWithTracks>({
                    id: 'root',
                    changeFn: (doc) => {
                        doc.tracks.tracks[0]!.activeAlternativeId = 'alt-2';
                    },
                });
                trackStore.hydrate();
                verify = snapshotRefusalGuards();
                return {
                    type: 'createTrackAlternative',
                    payload: {
                        trackId: 'alt-track',
                        name: 'New Alt',
                        duplicateActive: false,
                        alternativeId: 'alt-new',
                        expectedActiveAlternativeId: 'alt-1',
                    },
                };
            },
        }),
        withCleanup({
            title: 'deleteTrackAlternative refuses when expectedActiveAlternativeId diverges',
            actionType: 'deleteTrackAlternative',
            createDivergedAction: () => {
                seedTrackWithTwoAlternatives();
                mutateCrdtDoc<RootWithTracks>({
                    id: 'root',
                    changeFn: (doc) => {
                        doc.tracks.tracks[0]!.activeAlternativeId = 'alt-2';
                    },
                });
                trackStore.hydrate();
                verify = snapshotRefusalGuards();
                return {
                    type: 'deleteTrackAlternative',
                    payload: {
                        trackId: 'alt-track',
                        alternativeId: 'alt-3',
                        expectedActiveAlternativeId: 'alt-1',
                    },
                };
            },
        }),
        withCleanup({
            title: 'deleteTrackAlternative refuses guarded active deletion when fallbackAlternativeId is missing',
            actionType: 'deleteTrackAlternative',
            createDivergedAction: () => {
                seedTrackWithTwoAlternatives();
                verify = snapshotRefusalGuards();
                return {
                    type: 'deleteTrackAlternative',
                    payload: {
                        trackId: 'alt-track',
                        alternativeId: 'alt-1',
                        fallbackAlternativeId: 'alt-missing',
                        expectedActiveAlternativeId: 'alt-1',
                    },
                };
            },
        }),
        withCleanup({
            title: 'renameTrackAlternative refuses when expectedName diverges',
            actionType: 'renameTrackAlternative',
            createDivergedAction: () => {
                seedTrackWithTwoAlternatives();
                mutateCrdtDoc<RootWithTracks>({
                    id: 'root',
                    changeFn: (doc) => {
                        doc.tracks.tracks[0]!.alternatives[0]!.name = 'Peer Renamed';
                    },
                });
                trackStore.hydrate();
                verify = snapshotRefusalGuards();
                return {
                    type: 'renameTrackAlternative',
                    payload: {
                        trackId: 'alt-track',
                        alternativeId: 'alt-1',
                        name: 'Mine',
                        expectedName: 'Main',
                    },
                };
            },
        }),
        withCleanup({
            title: 'switchTrackAlternative refuses when expectedActiveAlternativeId diverges even if target is already active',
            actionType: 'switchTrackAlternative',
            createDivergedAction: () => {
                seedTrackWithTwoAlternatives();
                mutateCrdtDoc<RootWithTracks>({
                    id: 'root',
                    changeFn: (doc) => {
                        doc.tracks.tracks[0]!.activeAlternativeId = 'alt-2';
                    },
                });
                trackStore.hydrate();
                verify = snapshotRefusalGuards();
                return {
                    type: 'switchTrackAlternative',
                    payload: {
                        trackId: 'alt-track',
                        alternativeId: 'alt-2',
                        expectedActiveAlternativeId: 'alt-1',
                    },
                };
            },
        }),
        withCleanup({
            title: 'restoreTrackAlternativeState refuses when activeAlternativeId diverges from expected',
            actionType: 'restoreTrackAlternativeState',
            createDivergedAction: () => {
                seedTrackWithTwoAlternatives();
                mutateCrdtDoc<RootWithTracks>({
                    id: 'root',
                    changeFn: (doc) => {
                        doc.tracks.tracks[0]!.activeAlternativeId = 'alt-3';
                    },
                });
                trackStore.hydrate();
                verify = snapshotRefusalGuards();
                return {
                    type: 'restoreTrackAlternativeState',
                    payload: {
                        trackId: 'alt-track',
                        expected: {
                            alternatives: [{ id: 'alt-1' }, { id: 'alt-2' }, { id: 'alt-3' }],
                            activeAlternativeId: 'alt-1',
                            clips: [],
                        },
                        replacement: {
                            alternatives: [
                                { id: 'alt-1', name: 'Main', clips: [] },
                                { id: 'alt-2', name: 'Alt 2', clips: [] },
                            ],
                            activeAlternativeId: 'alt-1',
                            clips: [],
                        },
                    },
                };
            },
        }),
    ];
}

function makePatternInstanceFixtures(): readonly Slice1DivergedFixture[] {
    let verify: (() => void) | undefined;
    const withCleanup = (fixture: Omit<Slice1DivergedFixture, 'verifyRefusalNonEffects' | 'cleanup'>) => ({
        ...fixture,
        verifyRefusalNonEffects: () => verify?.(),
        cleanup: () => {
            verify = undefined;
            removeCrdtDoc('root');
            trackStore.set({ ...defaultTrackState, tracks: [] });
        },
    });

    return [
        withCleanup({
            title: 'restorePatternInstanceLink refuses when live link diverges from expected',
            actionType: 'restorePatternInstanceLink',
            createDivergedAction: () => {
                seedClipTrack({
                    trackId: 'pat-track',
                    clipId: 'pat-inst',
                    kind: 'midi',
                    parentClipId: 'peer-parent',
                    overrides: { gain: true },
                });
                verify = snapshotRefusalGuards();
                return {
                    type: 'restorePatternInstanceLink',
                    payload: {
                        clipId: 'pat-inst',
                        trackId: 'pat-track',
                        expected: {
                            parentClipId: { present: false },
                            overrides: { present: false },
                        },
                        replacement: {
                            parentClipId: { present: true, value: 'orig-parent' },
                            overrides: { present: true, value: {} },
                        },
                    },
                };
            },
        }),
        withCleanup({
            title: 'detachPatternInstance refuses when captured link diverges between describe and execute',
            actionType: 'detachPatternInstance',
            createDivergedAction: () => {
                seedClipTrack({
                    trackId: 'pat-track',
                    clipId: 'pat-inst',
                    kind: 'midi',
                    parentClipId: 'orig-parent',
                    overrides: {},
                });
                const action: AppAction = { type: 'detachPatternInstance', payload: { clipId: 'pat-inst' } };
                const handler = getCommandHandler(action);
                if (!handler?.describe(action).inverseAction) {
                    throw new Error('Expected detachPatternInstance inverse capture');
                }
                mutateCrdtDoc<RootWithTracks>({
                    id: 'root',
                    changeFn: (doc) => {
                        doc.tracks.tracks[0]!.clips[0]!.parentClipId = 'peer-parent';
                    },
                });
                trackStore.hydrate();
                verify = snapshotRefusalGuards();
                return action;
            },
        }),
        withCleanup({
            title: 'createPatternInstance refuses when targetTrackId is frozen between describe and execute',
            actionType: 'createPatternInstance',
            createDivergedAction: () => {
                seedClipTrack({ trackId: 'pat-track', clipId: 'pat-source', kind: 'midi' });
                const action: AppAction = {
                    type: 'createPatternInstance',
                    payload: {
                        sourceClipId: 'pat-source',
                        targetTrackId: 'pat-track',
                        startBeat: 8,
                        targetClipId: 'pat-created',
                    },
                };
                const handler = getCommandHandler(action);
                if (!handler?.describe(action).inverseAction) {
                    throw new Error('Expected createPatternInstance inverse capture');
                }
                mutateCrdtDoc<RootWithTracks>({
                    id: 'root',
                    changeFn: (doc) => {
                        doc.tracks.tracks[0]!.frozen = true;
                    },
                });
                trackStore.hydrate();
                verify = snapshotRefusalGuards();
                return action;
            },
        }),
    ];
}

function makeClipStretchFixtures(): readonly Slice1DivergedFixture[] {
    let verify: (() => void) | undefined;
    const withCleanup = (fixture: Omit<Slice1DivergedFixture, 'verifyRefusalNonEffects' | 'cleanup'>) => ({
        ...fixture,
        verifyRefusalNonEffects: () => verify?.(),
        cleanup: () => {
            verify = undefined;
            removeCrdtDoc('root');
            trackStore.set({ ...defaultTrackState, tracks: [] });
        },
    });

    const divergeRatio = (ratio: number) => {
        mutateCrdtDoc<RootWithTracks>({
            id: 'root',
            changeFn: (doc) => {
                doc.tracks.tracks[0]!.clips[0]!.stretchRatio = ratio;
            },
        });
        trackStore.hydrate();
    };

    return [
        withCleanup({
            title: 'restoreClipStretchState refuses when live clip stretch state diverges from expected',
            actionType: 'restoreClipStretchState',
            createDivergedAction: () => {
                seedClipTrack({ stretchMode: 'repitch', stretchRatio: 2 });
                verify = snapshotRefusalGuards();
                return {
                    type: 'restoreClipStretchState',
                    payload: {
                        clipId: 'stretch-clip',
                        expected: {
                            startBeat: 0,
                            endBeat: 4,
                            mode: { present: true, value: 'repitch' },
                            ratio: { present: true, value: 1.5 },
                        },
                        replacement: {
                            startBeat: 0,
                            endBeat: 4,
                            mode: { present: false, value: 'off' },
                            ratio: { present: false, value: 1 },
                        },
                    },
                };
            },
        }),
        withCleanup({
            title: 'fitClipToBeats refuses when clip stretch state diverges between describe and execute',
            actionType: 'fitClipToBeats',
            createDivergedAction: () => {
                seedClipTrack({ stretchMode: 'off', stretchRatio: 1 });
                const action: AppAction = {
                    type: 'fitClipToBeats',
                    payload: { clipId: 'stretch-clip', targetBeats: 8 },
                };
                const handler = getCommandHandler(action);
                if (!handler?.describe(action).inverseAction) {
                    throw new Error('Expected fitClipToBeats inverse capture');
                }
                divergeRatio(2);
                verify = snapshotRefusalGuards();
                return action;
            },
        }),
        withCleanup({
            title: 'setClipStretchMode refuses when clip stretch state diverges between describe and execute',
            actionType: 'setClipStretchMode',
            createDivergedAction: () => {
                seedClipTrack({ stretchMode: 'off', stretchRatio: 1 });
                const action: AppAction = {
                    type: 'setClipStretchMode',
                    payload: { clipId: 'stretch-clip', mode: 'timestretch' },
                };
                const handler = getCommandHandler(action);
                if (!handler?.describe(action).inverseAction) {
                    throw new Error('Expected setClipStretchMode inverse capture');
                }
                divergeRatio(1.75);
                verify = snapshotRefusalGuards();
                return action;
            },
        }),
        withCleanup({
            title: 'setClipStretchRatio refuses when clip stretch state diverges between describe and execute',
            actionType: 'setClipStretchRatio',
            createDivergedAction: () => {
                seedClipTrack({ stretchMode: 'repitch', stretchRatio: 1 });
                const action: AppAction = {
                    type: 'setClipStretchRatio',
                    payload: { clipId: 'stretch-clip', ratio: 2 },
                };
                const handler = getCommandHandler(action);
                if (!handler?.describe(action).inverseAction) {
                    throw new Error('Expected setClipStretchRatio inverse capture');
                }
                divergeRatio(1.5);
                verify = snapshotRefusalGuards();
                return action;
            },
        }),
    ];
}

function makeRecordingFixtures(): readonly Slice1DivergedFixture[] {
    let verify: (() => void) | undefined;
    const withCleanup = (fixture: Omit<Slice1DivergedFixture, 'verifyRefusalNonEffects' | 'cleanup'>) => ({
        ...fixture,
        verifyRefusalNonEffects: () => verify?.(),
        cleanup: () => {
            verify = undefined;
            removeCrdtDoc('root');
            trackStore.set({ ...defaultTrackState, tracks: [] });
        },
    });

    const recordedClip = {
        id: 'rec-clip',
        trackId: 'rec-track',
        name: 'Take 1',
        startBeat: 0,
        endBeat: 4,
        type: 'audio' as const,
        audioBufferId: 'rec-buf',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#4a9eff',
        locked: false,
        muted: false,
    };

    return [
        withCleanup({
            title: 'commitRecording refuses when the owning track no longer exists',
            actionType: 'commitRecording',
            createDivergedAction: () => {
                resetTrackRoot();
                setTrackStoreState({ ...defaultTrackState, tracks: [], selectedTrackId: null });
                flushAutomergeStorageWrites();
                verify = snapshotRefusalGuards();
                return { type: 'commitRecording', payload: { clip: recordedClip } };
            },
        }),
        withCleanup({
            title: 'discardRecording refuses when replay ownership cannot be verified',
            actionType: 'discardRecording',
            createDivergedAction: () => {
                seedClipTrack({ trackId: 'rec-track', clipId: 'rec-clip', kind: 'audio' });
                verify = snapshotRefusalGuards();
                return { type: 'discardRecording', payload: { clipId: 'rec-clip', retiredTakeLanes: [] } };
            },
        }),
        withCleanup({
            title: 'restoreRecording refuses when the clip id already exists on the track',
            actionType: 'restoreRecording',
            createDivergedAction: () => {
                seedClipTrack({ trackId: 'rec-track', clipId: 'rec-clip', kind: 'audio' });
                verify = snapshotRefusalGuards();
                return {
                    type: 'restoreRecording',
                    payload: {
                        clip: recordedClip,
                        retiredTakeLanes: [],
                        midiNotesSnapshot: null,
                        midiCcSnapshot: null,
                        midiPitchBendSnapshot: null,
                    },
                };
            },
        }),
    ];
}

export const ALTERNATIVE_PATTERN_STRETCH_RECORDING_CONFLICT_FIXTURES: readonly Slice1DivergedFixture[] = [
    ...makeTrackAlternativeFixtures(),
    ...makePatternInstanceFixtures(),
    ...makeClipStretchFixtures(),
    ...makeRecordingFixtures(),
];
