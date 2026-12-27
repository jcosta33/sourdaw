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

function resetMidiStore(): void {
    midiStore.set({
        probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
        notesByClipId: {},
        ccByClipId: {},
        pitchBendByClipId: {},
    });
}

function resetTrackRoot(): void {
    flushAutomergeStorageWrites();
    configureAutomergeStoragePort(null);
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    takeLaneStore.hydrate();
    midiStore.hydrate();
    takeLaneStore.set({ lanes: [] });
    resetMidiStore();
}

function cleanupFixtureRoot(): void {
    removeCrdtDoc('root');
    trackStore.set({ ...defaultTrackState, tracks: [] });
    takeLaneStore.set({ lanes: [] });
    resetMidiStore();
}

function snapshotRefusalGuards(): () => void {
    const raw = JSON.stringify(getCrdtDoc('root'));
    const tracks = structuredClone(trackStore.value);
    const takeLanes = structuredClone(takeLaneStore.value);
    const midi = structuredClone(midiStore.value);
    return () => {
        expect(JSON.stringify(getCrdtDoc('root'))).toBe(raw);
        expect(trackStore.value).toEqual(tracks);
        expect(takeLaneStore.value).toEqual(takeLanes);
        expect(midiStore.value).toEqual(midi);
    };
}

function scopedFixture(
    title: string,
    actionType: string,
    build: () => AppAction | Promise<AppAction>,
    reason?: string
): Slice1DivergedFixture {
    let verify: (() => void) | undefined;
    const fixture: Slice1DivergedFixture = {
        title,
        actionType,
        createDivergedAction: async () => {
            const action = await build();
            verify = snapshotRefusalGuards();
            return action;
        },
        verifyRefusalNonEffects: () => verify?.(),
        cleanup: () => {
            verify = undefined;
            cleanupFixtureRoot();
        },
    };
    if (reason !== undefined) {
        return { ...fixture, reason };
    }
    return fixture;
}

function seedTrackWithAlternatives(trackId = 'alt-track'): Track {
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

function setActiveAlt(activeAlternativeId: string): void {
    mutateCrdtDoc<RootWithTracks>({
        id: 'root',
        changeFn: (doc) => {
            doc.tracks.tracks[0]!.activeAlternativeId = activeAlternativeId;
        },
    });
    trackStore.hydrate();
}

function divergeStretchRatio(ratio: number): void {
    mutateCrdtDoc<RootWithTracks>({
        id: 'root',
        changeFn: (doc) => {
            doc.tracks.tracks[0]!.clips[0]!.stretchRatio = ratio;
        },
    });
    trackStore.hydrate();
}

function captureAndDiverge(action: AppAction, diverge: () => void, expectedInverseLabel: string): AppAction {
    const handler = getCommandHandler(action);
    if (!handler?.describe(action).inverseAction) {
        throw new Error(`Expected ${expectedInverseLabel} inverse capture`);
    }
    diverge();
    return action;
}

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

export const ALTERNATIVE_PATTERN_STRETCH_RECORDING_CONFLICT_FIXTURES: readonly Slice1DivergedFixture[] = [
    scopedFixture(
        'createTrackAlternative refuses when expectedActiveAlternativeId diverges',
        'createTrackAlternative',
        () => {
            seedTrackWithAlternatives();
            setActiveAlt('alt-2');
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
        }
    ),
    scopedFixture(
        'deleteTrackAlternative refuses when expectedActiveAlternativeId diverges',
        'deleteTrackAlternative',
        () => {
            seedTrackWithAlternatives();
            setActiveAlt('alt-2');
            return {
                type: 'deleteTrackAlternative',
                payload: {
                    trackId: 'alt-track',
                    alternativeId: 'alt-3',
                    expectedActiveAlternativeId: 'alt-1',
                },
            };
        }
    ),
    scopedFixture(
        'deleteTrackAlternative refuses guarded active deletion when fallbackAlternativeId is missing',
        'deleteTrackAlternative',
        () => {
            seedTrackWithAlternatives();
            return {
                type: 'deleteTrackAlternative',
                payload: {
                    trackId: 'alt-track',
                    alternativeId: 'alt-1',
                    fallbackAlternativeId: 'alt-missing',
                    expectedActiveAlternativeId: 'alt-1',
                },
            };
        }
    ),
    scopedFixture('renameTrackAlternative refuses when expectedName diverges', 'renameTrackAlternative', () => {
        seedTrackWithAlternatives();
        mutateCrdtDoc<RootWithTracks>({
            id: 'root',
            changeFn: (doc) => {
                doc.tracks.tracks[0]!.alternatives[0]!.name = 'Peer Renamed';
            },
        });
        trackStore.hydrate();
        return {
            type: 'renameTrackAlternative',
            payload: { trackId: 'alt-track', alternativeId: 'alt-1', name: 'Mine', expectedName: 'Main' },
        };
    }),
    scopedFixture(
        'switchTrackAlternative refuses when expectedActiveAlternativeId diverges even if target is already active',
        'switchTrackAlternative',
        () => {
            seedTrackWithAlternatives();
            setActiveAlt('alt-2');
            return {
                type: 'switchTrackAlternative',
                payload: { trackId: 'alt-track', alternativeId: 'alt-2', expectedActiveAlternativeId: 'alt-1' },
            };
        }
    ),
    scopedFixture(
        'restoreTrackAlternativeState refuses when activeAlternativeId diverges from expected',
        'restoreTrackAlternativeState',
        () => {
            seedTrackWithAlternatives();
            setActiveAlt('alt-3');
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
        }
    ),
    scopedFixture(
        'restorePatternInstanceLink refuses when live link diverges from expected',
        'restorePatternInstanceLink',
        () => {
            seedClipTrack({
                trackId: 'pat-track',
                clipId: 'pat-inst',
                kind: 'midi',
                parentClipId: 'peer-parent',
                overrides: { gain: true },
            });
            return {
                type: 'restorePatternInstanceLink',
                payload: {
                    clipId: 'pat-inst',
                    trackId: 'pat-track',
                    expected: { parentClipId: { present: false }, overrides: { present: false } },
                    replacement: {
                        parentClipId: { present: true, value: 'orig-parent' },
                        overrides: { present: true, value: {} },
                    },
                },
            };
        }
    ),
    scopedFixture(
        'detachPatternInstance refuses when captured link diverges between describe and execute',
        'detachPatternInstance',
        () => {
            seedClipTrack({
                trackId: 'pat-track',
                clipId: 'pat-inst',
                kind: 'midi',
                parentClipId: 'orig-parent',
                overrides: {},
            });
            return captureAndDiverge(
                { type: 'detachPatternInstance', payload: { clipId: 'pat-inst' } },
                () => {
                    mutateCrdtDoc<RootWithTracks>({
                        id: 'root',
                        changeFn: (doc) => {
                            doc.tracks.tracks[0]!.clips[0]!.parentClipId = 'peer-parent';
                        },
                    });
                    trackStore.hydrate();
                },
                'detachPatternInstance'
            );
        }
    ),
    scopedFixture(
        'createPatternInstance refuses when targetTrackId is frozen between describe and execute',
        'createPatternInstance',
        () => {
            seedClipTrack({ trackId: 'pat-track', clipId: 'pat-source', kind: 'midi' });
            return captureAndDiverge(
                {
                    type: 'createPatternInstance',
                    payload: {
                        sourceClipId: 'pat-source',
                        targetTrackId: 'pat-track',
                        startBeat: 8,
                        targetClipId: 'pat-created',
                    },
                },
                () => {
                    mutateCrdtDoc<RootWithTracks>({
                        id: 'root',
                        changeFn: (doc) => {
                            doc.tracks.tracks[0]!.frozen = true;
                        },
                    });
                    trackStore.hydrate();
                },
                'createPatternInstance'
            );
        }
    ),
    scopedFixture(
        'restoreClipStretchState refuses when live clip stretch state diverges from expected',
        'restoreClipStretchState',
        () => {
            seedClipTrack({ stretchMode: 'repitch', stretchRatio: 2 });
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
        }
    ),
    scopedFixture(
        'fitClipToBeats refuses when clip stretch state diverges between describe and execute',
        'fitClipToBeats',
        () => {
            seedClipTrack({ stretchMode: 'off', stretchRatio: 1 });
            return captureAndDiverge(
                { type: 'fitClipToBeats', payload: { clipId: 'stretch-clip', targetBeats: 8 } },
                () => divergeStretchRatio(2),
                'fitClipToBeats'
            );
        }
    ),
    scopedFixture(
        'setClipStretchMode refuses when clip stretch state diverges between describe and execute',
        'setClipStretchMode',
        () => {
            seedClipTrack({ stretchMode: 'off', stretchRatio: 1 });
            return captureAndDiverge(
                { type: 'setClipStretchMode', payload: { clipId: 'stretch-clip', mode: 'timestretch' } },
                () => divergeStretchRatio(1.75),
                'setClipStretchMode'
            );
        }
    ),
    scopedFixture(
        'setClipStretchRatio refuses when clip stretch state diverges between describe and execute',
        'setClipStretchRatio',
        () => {
            seedClipTrack({ stretchMode: 'repitch', stretchRatio: 1 });
            return captureAndDiverge(
                { type: 'setClipStretchRatio', payload: { clipId: 'stretch-clip', ratio: 2 } },
                () => divergeStretchRatio(1.5),
                'setClipStretchRatio'
            );
        }
    ),
    scopedFixture(
        'commitRecording refuses when the owning track no longer exists',
        'commitRecording',
        () => {
            resetTrackRoot();
            setTrackStoreState({ ...defaultTrackState, tracks: [], selectedTrackId: null });
            flushAutomergeStorageWrites();
            return { type: 'commitRecording', payload: { clip: recordedClip } };
        },
        'Track "rec-track" does not exist'
    ),
    scopedFixture('discardRecording refuses when replay ownership cannot be verified', 'discardRecording', () => {
        seedClipTrack({ trackId: 'rec-track', clipId: 'rec-clip', kind: 'audio' });
        return { type: 'discardRecording', payload: { clipId: 'rec-clip', retiredTakeLanes: [] } };
    }),
    scopedFixture('restoreRecording refuses when the clip id already exists on the track', 'restoreRecording', () => {
        seedClipTrack({ trackId: 'rec-track', clipId: 'rec-clip', kind: 'audio' });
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
    }),
];
