import { expect, vi, type MockInstance } from 'vitest';

import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    defaultGainEnvelopeStoreState,
    defaultTrackState,
    gainEnvelopeStore,
    takeLaneStore,
    trackStore,
    warpStateStore,
    type Clip,
    type Track,
} from '#/modules/Arrangement/stores';
import { addClip, createTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { audioBufferCache } from '#/modules/AudioEngine/stores';
import { automationStore } from '#/modules/Automation/stores';
import {
    captureProjectRootIdentity,
    createCrdtDoc,
    getCrdtDoc,
    mutateCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
} from '#/modules/CrdtDocument/useCases';
import { describeTransientDetectionFailure, setElasticRootIdentityProvider } from '#/modules/ElasticAudio/useCases';
import { type MidiClipNoteSnapshot } from '#/modules/MIDI/events';
import { LEGACY_MIDI_PROBABILITY_SEED, midiStore } from '#/modules/MIDI/stores';
import { projectSyncopatedArpeggio } from '#/modules/MIDI/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';
import { type AppAction } from '#/utils/handlerContract';
import {
    NotificationEventBus,
    setNotificationEventBus,
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
} from '#/utils/Notification/notificationEventBus';

import { getCommandHandler } from '../getCommandHandler';

import { type Slice1DivergedFixture } from './drumPreviewBranchConflictFixtures';

type RootWithTracks = { tracks: { tracks: Track[] } };

const SOURCE_CHORD: MidiClipNoteSnapshot[] = [
    { id: 'cp-n1', pitch: 60, startBeat: 0, duration: 2, velocity: 100, channel: 0 },
    { id: 'cp-n2', pitch: 64, startBeat: 0, duration: 2, velocity: 90, channel: 0 },
];

const EMPTY_MIDI = {
    notes: { present: false as const, value: [] },
    controlChanges: { present: false as const, value: [] },
    pitchBends: { present: false as const, value: [] },
};

const EMPTY_STRIP_SNAPSHOT = {
    trackId: 'cp-track',
    clips: [],
    clipOrder: [],
    clipSatellites: [],
    clipAutomationLanes: [],
};

const EMPTY_GLUE_SNAPSHOT = {
    trackId: 'cp-track',
    clips: [],
    clipOrder: [],
    midi: { clips: [], migratedAbsoluteNoteClipIds: { present: false as const, value: [] } },
    clipSatellites: [],
    clipAutomationLanes: [],
};

function makeAudioBuffer(samples: Float32Array, sampleRate = 48_000): AudioBuffer {
    const data = new Float32Array(samples);
    return {
        duration: data.length / sampleRate,
        length: data.length,
        numberOfChannels: 1,
        sampleRate,
        copyFromChannel: (destination, channelNumber, startInChannel = 0) => {
            if (channelNumber !== 0) {
                throw new RangeError('Only channel 0 exists');
            }
            destination.set(data.subarray(startInChannel, startInChannel + destination.length));
        },
        copyToChannel: (source, channelNumber, startInChannel = 0) => {
            if (channelNumber !== 0) {
                throw new RangeError('Only channel 0 exists');
            }
            data.set(source, startInChannel);
        },
        getChannelData: (channelNumber) => {
            if (channelNumber !== 0) {
                throw new RangeError('Only channel 0 exists');
            }
            return data;
        },
    };
}

function makeToneBuffer(sampleCount = 4800, amplitude = 0.5): AudioBuffer {
    const samples = new Float32Array(sampleCount);
    for (let i = 0; i < sampleCount; i++) {
        samples[i] = i % 2 === 0 ? amplitude : -amplitude;
    }
    return makeAudioBuffer(samples, 48_000);
}

let previousProjectState: typeof projectStore.value | undefined;
let previousNotificationBus: NotificationEventBus | undefined;
let audioBufferCacheSetSpy: MockInstance<(typeof audioBufferCache)['set']> | undefined;

function installNotificationBus(): void {
    try {
        previousNotificationBus = Container.get(NotificationEventBus);
    } catch {
        previousNotificationBus = undefined;
    }
    setNotificationEventBus(
        createEventBus<{
            'ui.notify': NotifyPayload;
            'ui.confirm': ConfirmPayload;
            'ui.prompt': PromptPayload;
        }>()
    );
}

function resetFixtureRoot(): void {
    flushAutomergeStorageWrites();
    configureAutomergeStoragePort(null);
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    takeLaneStore.hydrate();
    midiStore.hydrate();
    automationStore.hydrate();
    warpStateStore.hydrate();
    gainEnvelopeStore.hydrate();
    takeLaneStore.set({ lanes: [] });
    automationStore.set({ lanes: [] });
    warpStateStore.set({ states: {} });
    gainEnvelopeStore.set(defaultGainEnvelopeStoreState);
    transportStore.set({ ...defaultTransportState, tempo: 120, isPlaying: false, isRecording: false });
    tempoMapStore.set({ changes: [] });
    midiStore.set({
        probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
        notesByClipId: {},
        ccByClipId: {},
        pitchBendByClipId: {},
    });
}

function cleanupFixtureRoot(): void {
    flushAutomergeStorageWrites();
    configureAutomergeStoragePort(null);
    setElasticRootIdentityProvider(null);
    if (previousNotificationBus !== undefined) {
        setNotificationEventBus(previousNotificationBus);
        previousNotificationBus = undefined;
    }
    if (previousProjectState !== undefined) {
        projectStore.set(previousProjectState);
        previousProjectState = undefined;
    }
    audioBufferCacheSetSpy = undefined;
    vi.restoreAllMocks();
    removeCrdtDoc('root');
    trackStore.set({ ...defaultTrackState, tracks: [] });
    takeLaneStore.set({ lanes: [] });
    automationStore.set({ lanes: [] });
    warpStateStore.set({ states: {} });
    gainEnvelopeStore.set(defaultGainEnvelopeStoreState);
    transportStore.set(defaultTransportState);
    tempoMapStore.set({ changes: [] });
    midiStore.set({
        probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
        notesByClipId: {},
        ccByClipId: {},
        pitchBendByClipId: {},
    });
}

function snapshotRefusalGuards(): () => void {
    const raw = JSON.stringify(getCrdtDoc('root'));
    const tracks = structuredClone(trackStore.value);
    const takeLanes = structuredClone(takeLaneStore.value);
    const automation = structuredClone(automationStore.value);
    const warpStates = structuredClone(warpStateStore.value);
    const gainEnvelopes = structuredClone(gainEnvelopeStore.value);
    const midi = structuredClone(midiStore.value);
    return () => {
        expect(JSON.stringify(getCrdtDoc('root'))).toBe(raw);
        expect(trackStore.value).toEqual(tracks);
        expect(takeLaneStore.value).toEqual(takeLanes);
        expect(automationStore.value).toEqual(automation);
        expect(warpStateStore.value).toEqual(warpStates);
        expect(gainEnvelopeStore.value).toEqual(gainEnvelopes);
        expect(midiStore.value).toEqual(midi);
        if (audioBufferCacheSetSpy) {
            expect(audioBufferCacheSetSpy).not.toHaveBeenCalled();
        }
    };
}

function scopedFixture(
    title: string,
    actionType: string,
    build: () => AppAction | Promise<AppAction>,
    reason?: string,
    reported?: true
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
        return reported === true ? { ...fixture, reason, reported: true } : { ...fixture, reason };
    }
    return fixture;
}

function makeClip(overrides: Partial<Clip> & { id: string }): Clip {
    const type = overrides.type ?? 'audio';
    return {
        trackId: 'cp-track',
        name: `Clip ${overrides.id}`,
        startBeat: 0,
        endBeat: 4,
        type,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#4a9eff',
        locked: false,
        muted: false,
        ...overrides,
    };
}

function seedAudioTrack(clips: Clip[], bufferMap?: Record<string, AudioBuffer>): void {
    resetFixtureRoot();
    audioBufferCacheSetSpy = vi.spyOn(audioBufferCache, 'set').mockImplementation(() => undefined);
    if (bufferMap) {
        vi.spyOn(audioBufferCache, 'get').mockImplementation((id) => bufferMap[id]);
    }
    const baseTrack = createTrack({ id: 'cp-track', name: 'Audio', kind: 'audio', withoutDefaultDevice: true });
    const track: Track = { ...baseTrack, clips };
    setTrackStoreState({ ...defaultTrackState, tracks: [track], selectedTrackId: track.id });
    flushAutomergeStorageWrites();
}

function seedMidiTrack(clips: Clip[], notesByClipId: Record<string, MidiClipNoteSnapshot[]>): void {
    resetFixtureRoot();
    const track = createTrack({ id: 'cp-track', name: 'MIDI', kind: 'midi', withoutDefaultDevice: true });
    setTrackStoreState({ ...defaultTrackState, tracks: [track], selectedTrackId: track.id });
    for (const clip of clips) {
        addClip({
            id: clip.id,
            trackId: track.id,
            name: clip.name,
            startBeat: clip.startBeat,
            endBeat: clip.endBeat,
            type: 'midi',
            midiOffsetBeats: clip.midiOffsetBeats,
        });
    }
    midiStore.set({
        probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
        notesByClipId: structuredClone(notesByClipId),
        ccByClipId: {},
        pitchBendByClipId: {},
    });
    flushAutomergeStorageWrites();
}

function mutateClip(clipId: string, updater: (clip: Clip) => void): void {
    flushAutomergeStorageWrites();
    mutateCrdtDoc<RootWithTracks>({
        id: 'root',
        changeFn: (doc) => {
            for (const track of doc.tracks.tracks) {
                const clip = track.clips.find((candidate) => candidate.id === clipId);
                if (clip) {
                    updater(clip);
                }
            }
        },
    });
    trackStore.hydrate();
}

function mutateTrack(trackId: string, updater: (track: Track) => void): void {
    flushAutomergeStorageWrites();
    mutateCrdtDoc<RootWithTracks>({
        id: 'root',
        changeFn: (doc) => {
            const track = doc.tracks.tracks.find((candidate) => candidate.id === trackId);
            if (track) {
                updater(track);
            }
        },
    });
    trackStore.hydrate();
}

function captureAndDiverge(action: AppAction, diverge: () => void, label: string): AppAction {
    const handler = getCommandHandler(action);
    if (!handler?.describe(action).inverseAction) {
        throw new Error(`Expected ${label} inverse capture`);
    }
    diverge();
    return action;
}

export const CLIP_PROCESSING_CONFLICT_FIXTURES: readonly Slice1DivergedFixture[] = [
    scopedFixture(
        'splitClip refuses audio clip when live clip diverges between describe and execute',
        'splitClip',
        () => {
            const clip = makeClip({
                id: 'cp-split-a',
                trackId: 'cp-track',
                startBeat: 0,
                endBeat: 8,
                audioBufferId: 'cp-buf-split',
            });
            seedAudioTrack([clip], { 'cp-buf-split': makeToneBuffer(4800, 0.5) });
            return captureAndDiverge(
                { type: 'splitClip', payload: { clipId: 'cp-split-a', beat: 4 } },
                () =>
                    mutateClip('cp-split-a', (candidate) => {
                        candidate.endBeat = 10;
                    }),
                'splitClip audio'
            );
        }
    ),
    scopedFixture(
        'splitClip refuses MIDI clip when live clip diverges between describe and execute',
        'splitClip',
        () => {
            const clip = makeClip({
                id: 'cp-split-m',
                trackId: 'cp-track',
                type: 'midi',
                startBeat: 0,
                endBeat: 8,
            });
            seedMidiTrack([clip], { 'cp-split-m': SOURCE_CHORD });
            return captureAndDiverge(
                { type: 'splitClip', payload: { clipId: 'cp-split-m', beat: 4 } },
                () =>
                    mutateClip('cp-split-m', (candidate) => {
                        candidate.name = 'Peer Renamed';
                    }),
                'splitClip midi'
            );
        }
    ),
    scopedFixture(
        'restoreClipSplitState refuses when expected left clip snapshot diverges',
        'restoreClipSplitState',
        () => {
            const live = makeClip({
                id: 'cp-rs-clip',
                trackId: 'cp-track',
                type: 'midi',
                startBeat: 0,
                endBeat: 8,
                name: 'Peer Edit',
            });
            seedMidiTrack([live], { 'cp-rs-clip': SOURCE_CHORD });
            const staleLeft = { ...live, name: 'Stale Name' };
            return {
                type: 'restoreClipSplitState',
                payload: {
                    clipId: 'cp-rs-clip',
                    rightClipId: 'cp-rs-right',
                    expected: {
                        trackId: 'cp-track',
                        leftClip: staleLeft,
                        rightClip: null,
                        rightClipIndex: 1,
                        sourceMidi: EMPTY_MIDI,
                        rightMidi: EMPTY_MIDI,
                    },
                    replacement: {
                        trackId: 'cp-track',
                        leftClip: { ...staleLeft, endBeat: 4 },
                        rightClip: { ...staleLeft, id: 'cp-rs-right', startBeat: 4, endBeat: 8 },
                        rightClipIndex: 1,
                        sourceMidi: EMPTY_MIDI,
                        rightMidi: EMPTY_MIDI,
                    },
                },
            };
        }
    ),
    scopedFixture(
        'glueClips refuses a stale carried plan',
        'glueClips',
        () => {
            seedMidiTrack(
                [
                    makeClip({ id: 'cp-g1', trackId: 'cp-track', type: 'midi', startBeat: 0, endBeat: 4 }),
                    makeClip({ id: 'cp-g2', trackId: 'cp-track', type: 'midi', startBeat: 4, endBeat: 8 }),
                ],
                { 'cp-g1': SOURCE_CHORD, 'cp-g2': [] }
            );
            return {
                type: 'glueClips',
                payload: {
                    clipIds: ['cp-g1', 'cp-g2'],
                    targetClipId: 'cp-g-stale',
                    expected: EMPTY_GLUE_SNAPSHOT,
                    replacement: EMPTY_GLUE_SNAPSHOT,
                },
            };
        },
        'The glue this command recorded no longer matches the project'
    ),
    scopedFixture('restoreClipGlueState refuses when expected snapshot diverges', 'restoreClipGlueState', () => {
        const clip = makeClip({
            id: 'cp-rg1',
            trackId: 'cp-track',
            type: 'midi',
            startBeat: 0,
            endBeat: 4,
        });
        seedMidiTrack([clip], { 'cp-rg1': SOURCE_CHORD });
        return {
            type: 'restoreClipGlueState',
            payload: {
                expected: {
                    ...EMPTY_GLUE_SNAPSHOT,
                    clips: [{ ...clip, name: 'Diverged' }],
                    clipOrder: [clip.id],
                    midi: {
                        clips: [{ clipId: clip.id, data: EMPTY_MIDI }],
                        migratedAbsoluteNoteClipIds: { present: false, value: [] },
                    },
                },
                replacement: EMPTY_GLUE_SNAPSHOT,
            },
        };
    }),
    scopedFixture(
        'crossfadeClips refuses when clip endBeat diverges between describe and execute',
        'crossfadeClips',
        () => {
            seedAudioTrack([
                makeClip({ id: 'cp-xf1', trackId: 'cp-track', startBeat: 0, endBeat: 4 }),
                makeClip({ id: 'cp-xf2', trackId: 'cp-track', startBeat: 4, endBeat: 8 }),
            ]);
            return captureAndDiverge(
                { type: 'crossfadeClips', payload: { clipAId: 'cp-xf1', clipBId: 'cp-xf2', durationBeats: 1 } },
                () =>
                    mutateClip('cp-xf1', (candidate) => {
                        candidate.endBeat = 4.75;
                    }),
                'crossfadeClips'
            );
        }
    ),
    scopedFixture('restoreCrossfadeClips refuses when expected snapshot diverges', 'restoreCrossfadeClips', () => {
        seedAudioTrack([
            makeClip({ id: 'cp-rxf1', trackId: 'cp-track', startBeat: 0, endBeat: 5, fadeOutBeats: 0 }),
            makeClip({ id: 'cp-rxf2', trackId: 'cp-track', startBeat: 4, endBeat: 8, fadeInBeats: 0 }),
        ]);
        return {
            type: 'restoreCrossfadeClips',
            payload: {
                clipAId: 'cp-rxf1',
                clipBId: 'cp-rxf2',
                expected: { clipAEndBeat: 4, clipAFadeOutBeats: 0, clipBStartBeat: 4, clipBFadeInBeats: 0 },
                replacement: { clipAEndBeat: 4.5, clipAFadeOutBeats: 0.5, clipBStartBeat: 3.5, clipBFadeInBeats: 0.5 },
            },
        };
    }),
    scopedFixture('restoreCrossfadeClips refuses when owning track is frozen', 'restoreCrossfadeClips', () => {
        seedAudioTrack([
            makeClip({ id: 'cp-rxf3', trackId: 'cp-track', startBeat: 0, endBeat: 4, fadeOutBeats: 0 }),
            makeClip({ id: 'cp-rxf4', trackId: 'cp-track', startBeat: 4, endBeat: 8, fadeInBeats: 0 }),
        ]);
        mutateTrack('cp-track', (track) => {
            track.frozen = true;
        });
        return {
            type: 'restoreCrossfadeClips',
            payload: {
                clipAId: 'cp-rxf3',
                clipBId: 'cp-rxf4',
                expected: { clipAEndBeat: 4, clipAFadeOutBeats: 0, clipBStartBeat: 4, clipBFadeInBeats: 0 },
                replacement: { clipAEndBeat: 4.5, clipAFadeOutBeats: 0.5, clipBStartBeat: 3.5, clipBFadeInBeats: 0.5 },
            },
        };
    }),
    scopedFixture(
        'stripSilence refuses a locked clip',
        'stripSilence',
        () => {
            seedAudioTrack([
                makeClip({
                    id: 'cp-ss-lock',
                    trackId: 'cp-track',
                    startBeat: 0,
                    endBeat: 4,
                    locked: true,
                    audioBufferId: 'cp-buf-ss',
                }),
            ]);
            return { type: 'stripSilence', payload: { clipId: 'cp-ss-lock' } };
        },
        'The clip is locked'
    ),
    scopedFixture(
        'stripSilence refuses a stale carried plan',
        'stripSilence',
        () => {
            seedAudioTrack([
                makeClip({
                    id: 'cp-ss-plan',
                    trackId: 'cp-track',
                    startBeat: 0,
                    endBeat: 4,
                    audioBufferId: 'cp-buf-ss',
                }),
            ]);
            return {
                type: 'stripSilence',
                payload: {
                    clipId: 'cp-ss-plan',
                    expected: EMPTY_STRIP_SNAPSHOT,
                    replacement: EMPTY_STRIP_SNAPSHOT,
                },
            };
        },
        'The strip silence this command recorded no longer matches the project'
    ),
    scopedFixture(
        'restoreStripSilenceState refuses when expected snapshot diverges',
        'restoreStripSilenceState',
        () => {
            const clip = makeClip({
                id: 'cp-rss1',
                trackId: 'cp-track',
                startBeat: 0,
                endBeat: 4,
                audioBufferId: 'cp-buf-ss',
            });
            seedAudioTrack([clip]);
            return {
                type: 'restoreStripSilenceState',
                payload: {
                    expected: {
                        ...EMPTY_STRIP_SNAPSHOT,
                        clips: [{ ...clip, endBeat: 8 }],
                        clipOrder: [clip.id],
                        clipSatellites: [{ clipId: clip.id, gainEnvelope: null, warpState: null }],
                    },
                    replacement: EMPTY_STRIP_SNAPSHOT,
                },
            };
        }
    ),
    scopedFixture(
        'slipClipContent refuses audio clip when live media owner diverges between describe and execute',
        'slipClipContent',
        () => {
            seedAudioTrack([
                makeClip({
                    id: 'cp-slip-a',
                    trackId: 'cp-track',
                    type: 'audio',
                    audioBufferId: 'cp-buf-slip',
                    audioOffsetBeats: 0,
                }),
            ]);
            return captureAndDiverge(
                { type: 'slipClipContent', payload: { clipId: 'cp-slip-a', clipType: 'audio', offset: 1 } },
                () =>
                    mutateClip('cp-slip-a', (candidate) => {
                        candidate.audioBufferId = 'cp-buf-peer';
                    }),
                'slipClipContent audio'
            );
        }
    ),
    scopedFixture('slipClipContent refuses MIDI clip when expectedOffset diverges', 'slipClipContent', () => {
        seedMidiTrack(
            [
                makeClip({
                    id: 'cp-slip-m',
                    trackId: 'cp-track',
                    type: 'midi',
                    startBeat: 0,
                    endBeat: 8,
                    midiOffsetBeats: 3,
                }),
            ],
            { 'cp-slip-m': SOURCE_CHORD }
        );
        return {
            type: 'slipClipContent',
            payload: { clipId: 'cp-slip-m', clipType: 'midi', offset: 1, expectedOffset: 0 },
        };
    }),
    scopedFixture(
        'reverseClip refuses when reversedBufferId already exists',
        'reverseClip',
        () => {
            seedAudioTrack(
                [
                    makeClip({ id: 'cp-rev1', trackId: 'cp-track', audioBufferId: 'cp-buf-rev1' }),
                    makeClip({ id: 'cp-rev2', trackId: 'cp-track', audioBufferId: 'cp-buf-existing' }),
                ],
                { 'cp-buf-rev1': makeToneBuffer(4800, 0.5), 'cp-buf-existing': makeToneBuffer(4800, 0.5) }
            );
            return {
                type: 'reverseClip',
                payload: { clipId: 'cp-rev1', reversedBufferId: 'cp-buf-existing' },
            };
        },
        'Audio buffer "cp-buf-existing" already exists, so it cannot hold the reversed audio'
    ),
    scopedFixture(
        'reverseClip refuses when clip audioBufferId diverges between describe and execute',
        'reverseClip',
        () => {
            seedAudioTrack([makeClip({ id: 'cp-rev3', trackId: 'cp-track', audioBufferId: 'cp-buf-rev3' })], {
                'cp-buf-rev3': makeToneBuffer(4800, 0.5),
            });
            return captureAndDiverge(
                { type: 'reverseClip', payload: { clipId: 'cp-rev3', reversedBufferId: 'cp-buf-rev3-out' } },
                () =>
                    mutateClip('cp-rev3', (candidate) => {
                        candidate.audioBufferId = 'cp-buf-peer';
                    }),
                'reverseClip'
            );
        }
    ),
    scopedFixture('normalizeClip refuses when clip gain diverges between describe and execute', 'normalizeClip', () => {
        seedAudioTrack([makeClip({ id: 'cp-norm', trackId: 'cp-track', audioBufferId: 'cp-buf-norm', gain: 0.5 })], {
            'cp-buf-norm': makeToneBuffer(16, 0.5),
        });
        return captureAndDiverge(
            { type: 'normalizeClip', payload: { clipId: 'cp-norm' } },
            () =>
                mutateClip('cp-norm', (candidate) => {
                    candidate.gain = 1.25;
                }),
            'normalizeClip'
        );
    }),
    scopedFixture('arpeggiate refuses when expectedNotes diverges on a guarded payload', 'arpeggiate', () => {
        seedMidiTrack([makeClip({ id: 'cp-arp', trackId: 'cp-track', type: 'midi', startBeat: 0, endBeat: 4 })], {
            'cp-arp': [{ id: 'peer', pitch: 67, startBeat: 0, duration: 1, velocity: 80, channel: 0 }],
        });
        const projection = projectSyncopatedArpeggio({ notes: SOURCE_CHORD });
        if (!projection) {
            throw new Error('Expected syncopated arpeggio projection');
        }
        return {
            type: 'arpeggiate',
            payload: {
                clipId: 'cp-arp',
                expectedTrackId: 'cp-track',
                trackName: 'MIDI',
                expectedTrackFrozen: false,
                clipName: 'Clip cp-arp',
                expectedClipLocked: false,
                expectedNotes: structuredClone(SOURCE_CHORD),
                addedNotes: projection.addedNotes.map((note, index) => ({ id: `arp-${String(index)}`, ...note })),
            },
        };
    }),
    scopedFixture('arpeggiate refuses an incomplete guard bundle', 'arpeggiate', () => {
        seedMidiTrack([makeClip({ id: 'cp-arp2', trackId: 'cp-track', type: 'midi', startBeat: 0, endBeat: 4 })], {
            'cp-arp2': SOURCE_CHORD,
        });
        return {
            type: 'arpeggiate',
            payload: { clipId: 'cp-arp2', expectedTrackId: 'cp-track', expectedTrackFrozen: false },
        };
    }),
    scopedFixture(
        'detectTransients refuses when target clip is missing',
        'detectTransients',
        () => {
            resetFixtureRoot();
            installNotificationBus();
            previousProjectState = projectStore.value;
            projectStore.set({ ...defaultProjectStoreState, initialized: true, loading: false });
            setElasticRootIdentityProvider(captureProjectRootIdentity);
            setTrackStoreState({ ...defaultTrackState, tracks: [], selectedTrackId: null });
            flushAutomergeStorageWrites();
            return { type: 'detectTransients', payload: { clipId: 'cp-dt-missing' } };
        },
        describeTransientDetectionFailure({ code: 'clip-not-found' }).reason,
        true
    ),
    scopedFixture(
        'detectTransients refuses when target clip is not an audio clip',
        'detectTransients',
        () => {
            seedMidiTrack(
                [makeClip({ id: 'cp-dt-midi', trackId: 'cp-track', type: 'midi', startBeat: 0, endBeat: 4 })],
                { 'cp-dt-midi': SOURCE_CHORD }
            );
            installNotificationBus();
            previousProjectState = projectStore.value;
            projectStore.set({ ...defaultProjectStoreState, initialized: true, loading: false });
            setElasticRootIdentityProvider(captureProjectRootIdentity);
            return { type: 'detectTransients', payload: { clipId: 'cp-dt-midi' } };
        },
        describeTransientDetectionFailure({ code: 'clip-not-audio' }).reason,
        true
    ),
    scopedFixture(
        'quantizeTransients refuses a stale carried plan',
        'quantizeTransients',
        () => {
            seedAudioTrack([makeClip({ id: 'cp-qt', trackId: 'cp-track', audioBufferId: 'cp-buf-qt' })], {
                'cp-buf-qt': makeToneBuffer(4800, 0.5),
            });
            return {
                type: 'quantizeTransients',
                payload: {
                    clipId: 'cp-qt',
                    gridSize: 0.25,
                    strength: 100,
                    plan: {
                        source: { audioBufferId: 'cp-buf-qt', sampleRate: 48_000, length: 4800 },
                        clock: { tempo: 120, changes: [] },
                        expected: EMPTY_STRIP_SNAPSHOT,
                        replacement: EMPTY_STRIP_SNAPSHOT,
                        moves: [],
                        skipped: [],
                    },
                },
            };
        },
        'The transient quantize this command recorded no longer matches the project'
    ),
];
