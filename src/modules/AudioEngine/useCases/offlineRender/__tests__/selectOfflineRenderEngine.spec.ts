/**
 * The engine choice itself, and the promise attached to it (#2225).
 *
 * `selectOfflineRenderEngine` is where a desktop export decides whether the
 * native engine takes it, and the file's own header makes two promises about
 * that decision:
 *
 *   1. **Every web answer carries a reason**, and a *degraded* one — a native
 *      engine that existed here and was passed over — reaches the user. The
 *      last case below measures that end to end, through `renderOffline` and
 *      out of `onWarning`, because a reason nobody surfaces is not
 *      observability.
 *   2. **A content gate degrades instead of exporting into a native refusal.**
 *      Each gate therefore gets a case that names the shape it refuses, so a
 *      gate deleted or narrowed reds here rather than in a bounce that falls
 *      back after building the whole graph twice.
 *
 * Only the probe is mocked. The gates run against real `Track` values, because
 * the gate predicates read project fields and a stubbed project would let a
 * gate that reads the wrong field pass.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import {
    gainEnvelopeStore,
    type Device,
    type GainEnvelopePoint,
    type Track,
    type TrackStoreState,
} from '#/modules/Arrangement/stores';
import { LEGACY_MIDI_PROBABILITY_SEED, type MidiStoreState } from '#/modules/MIDI/stores';
import { defaultPluginScanState, pluginScanStore } from '#/modules/PluginHost/stores';
import { type TransportState } from '#/modules/Transport/stores';

import { type NativeGraphTransport } from '../../../repositories/nativeGraph/nativeGraphTransport';
import { NATIVE_OFFLINE_RENDER_MAX_FRAMES } from '../../../repositories/nativeGraph/nativeOfflineRenderFrames';
import { type NativeGraphAvailability } from '../../../repositories/nativeGraph/probeNativeGraphTransport';
import { configureAudioDeviceRuntimeSink } from '../../configureAudioDeviceRuntimeSink';
import { renderOffline } from '../../renderOffline';
import { nativeOfflineDeviceEntries } from '../nativeOfflineDeviceEntries';
import { type NativeOfflineHostedRuntime } from '../nativeOfflineHostedDevice';
import { readScannedPluginKind } from '../readScannedPluginKind';
import { resolveOutputTarget } from '../resolveOutputTarget';
import { type OfflineRenderContext } from '../resolveRenderContext';
import { selectOfflineRenderEngine, type SelectOfflineRenderEngineInput } from '../selectOfflineRenderEngine';

import { createNullTestRenderHarness } from './nullTestRenderHarness';

const mocks = vi.hoisted(() => {
    const state: {
        /** What `probeNativeGraphTransport` answers. The whole desktop half. */
        availability: unknown;
        /** The project `renderOffline` resolves, for the last case only. */
        renderContext: unknown;
    } = { availability: null, renderContext: null };
    return state;
});

vi.mock('../../../repositories/nativeGraph/probeNativeGraphTransport', () => ({
    probeNativeGraphTransport: () => Promise.resolve(mocks.availability as NativeGraphAvailability),
}));

vi.mock('../resolveRenderContext', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../resolveRenderContext')>();
    return { ...actual, resolveRenderContext: () => mocks.renderContext as OfflineRenderContext };
});

/**
 * Stands in for the addon's transport. Every method throws: the selection
 * issues no command, and a case that started issuing one would say so here
 * rather than pass on a silently permissive stub.
 */
const stubTransport: NativeGraphTransport = {
    registerTimelineSample: () => Promise.reject(new Error('the selection spec issues no command')),
    beginLevainBank: () => Promise.reject(new Error('the selection spec issues no command')),
    registerLevainSample: () => Promise.reject(new Error('the selection spec issues no command')),
    commitLevainBank: () => Promise.reject(new Error('the selection spec issues no command')),
    releaseLevainBank: () => Promise.reject(new Error('the selection spec issues no command')),
    renderGraphOffline: () => Promise.reject(new Error('the selection spec issues no command')),
    beginGraphOffline: () => Promise.reject(new Error('the selection spec issues no command')),
    nextGraphOfflineSection: () => Promise.reject(new Error('the selection spec issues no command')),
    mapGraphBatch: () => Promise.reject(new Error('the selection spec issues no command')),
    applyGraphCommands: () => Promise.reject(new Error('the selection spec issues no command')),
};

// Field-identical replica of Arrangement's TrackDummy fixture — foreign test
// fixtures have no compliant cross-module path (models are not re-exported).
function createTrack(overrides?: Partial<Track>): Track {
    return {
        id: 'track-1',
        name: 'Track 1',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#ff0000',
        clips: [],
        devices: [],
        sends: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'hw_out',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        midiFx: [],
        ...overrides,
    };
}

function createClip(
    overrides: Partial<Track['clips'][number]> & { id: string; trackId: string }
): Track['clips'][number] {
    return {
        name: overrides.id,
        startBeat: 0,
        endBeat: 1,
        type: 'audio',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#00ff00',
        locked: false,
        muted: false,
        ...overrides,
    };
}

/** Ten minutes at 44.1 kHz: inside the native one-shot reply bound. */
const FITTING_FRAME_COUNT = 44_100 * 600;

/** A project the native engine can hold: no gate applies. */
function cleanProject(): {
    renderableTracks: Track[];
    scheduledTracks: Track[];
    frameCount: number;
    sidechainRoutes: [];
} {
    const track = createTrack({
        id: 'track-a',
        clips: [createClip({ id: 'clip-a', trackId: 'track-a', audioBufferId: 'mat-a' })],
        sends: [{ busId: 'bus-1', level: 0.5, preFader: false }] as Track['sends'],
    });
    const bus = createTrack({ id: 'bus-1', name: 'Bus 1', kind: 'bus' });
    return {
        renderableTracks: [track, bus],
        scheduledTracks: [track],
        frameCount: FITTING_FRAME_COUNT,
        sidechainRoutes: [],
    };
}

/** Seed one clip's envelope straight into the store the gates read. */
function seedEnvelope(clipId: string, points: GainEnvelopePoint[], enabled: boolean): void {
    const current = gainEnvelopeStore.value?.envelopes ?? {};
    gainEnvelopeStore.set({ envelopes: { ...current, [clipId]: { clipId, points, enabled } } });
}

beforeEach(() => {
    configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
});

describe('selectOfflineRenderEngine — the choice and its reason (#2225)', () => {
    beforeEach(() => {
        mocks.availability = { available: false, reason: 'no desktop bridge (browser runtime)', runtime: 'browser' };
        mocks.renderContext = null;
        gainEnvelopeStore.set({ envelopes: {} });
    });

    it('renders a browser export through Web Audio without calling it a degradation', async () => {
        const selection = await selectOfflineRenderEngine(cleanProject());

        expect(selection).toEqual({
            engine: 'web-audio/offline',
            reason: 'no desktop bridge (browser runtime)',
            degraded: false,
        });
    });

    it('degrades a desktop export whose addon does not answer, and keeps the probe reason', async () => {
        mocks.availability = {
            available: false,
            reason: 'native graph commands unavailable: addon not loaded',
            runtime: 'desktop',
        };

        const selection = await selectOfflineRenderEngine(cleanProject());

        expect(selection).toEqual({
            engine: 'web-audio/offline',
            reason: 'native graph commands unavailable: addon not loaded',
            degraded: true,
        });
    });

    it('hands a healthy desktop export of a holdable project to the native engine', async () => {
        mocks.availability = { available: true, transport: stubTransport };

        const selection = await selectOfflineRenderEngine(cleanProject());

        // The transport identity matters: the caller renders through exactly
        // the transport the probe proved, never a second one it constructs.
        expect(selection).toEqual({ engine: 'native/offline', transport: stubTransport });
    });

    it('retains the exact supported availability receipt supplied by the caller', async () => {
        const receipt = {
            available: true as const,
            transport: stubTransport,
            graphCapabilities: { fractionalClipFadeIntervals: true as const },
        };

        const selection = await selectOfflineRenderEngine(cleanProject(), receipt);

        expect(selection.engine).toBe('native/offline');
        expect('receipt' in selection && selection.receipt).toBe(receipt);
    });

    it('hands a bus whose default output names the master track to the native engine', async () => {
        mocks.availability = { available: true, transport: stubTransport };
        const master = createTrack({ id: 'master', name: 'Master', kind: 'master', outputId: 'hw_out' });
        const track = createTrack({
            id: 'track-a',
            outputId: 'master',
            clips: [createClip({ id: 'clip-a', trackId: 'track-a', audioBufferId: 'mat-a' })],
        });
        const bus = createTrack({ id: 'bus-1', name: 'Bus 1', kind: 'bus', outputId: 'master' });
        const trackStripIds = new Set(['master', 'track-a']);
        const busStripIds = new Set(['bus-1']);

        // Native because the edge stays a track-to-master-strip route, not
        // because the mapper remapped it onto the engine sum.
        expect(
            resolveOutputTarget({
                outputId: bus.outputId,
                busStripIds,
                trackStripIds,
            })
        ).toEqual({ kind: 'track', trackId: 'master' });

        const selection = await selectOfflineRenderEngine({
            renderableTracks: [master, track, bus],
            scheduledTracks: [track],
            frameCount: FITTING_FRAME_COUNT,
            sidechainRoutes: [],
        });

        expect(selection).toEqual({ engine: 'native/offline', transport: stubTransport });
    });

    /**
     * Live native already honours bus mute, pan and solo (#3103). The selector
     * used to refuse pan/mute and force Web Audio; these cases pin that the
     * engine that holds the shape is the one that renders it.
     */
    it.each([
        { name: 'a panned bus', bus: { pan: 25 } },
        { name: 'a muted bus', bus: { muted: true } },
        { name: 'a soloed bus', bus: { soloed: true } },
    ])('hands $name to the native engine', async ({ bus }) => {
        mocks.availability = { available: true, transport: stubTransport };
        const { renderableTracks, scheduledTracks } = cleanProject();
        const project = {
            scheduledTracks,
            frameCount: FITTING_FRAME_COUNT,
            sidechainRoutes: [],
            renderableTracks: renderableTracks.map((track) => (track.kind === 'bus' ? { ...track, ...bus } : track)),
        };

        const selection = await selectOfflineRenderEngine(project);

        expect(selection).toEqual({ engine: 'native/offline', transport: stubTransport });
    });

    /**
     * #5067 — the native bus strip carries pre- and post-fader send taps, so a
     * bus-origin send is no longer a reason to leave the native engine (the
     * #3658 gate is retired). Every shape that gate used to degrade renders
     * natively now.
     */
    describe('bus-origin sends — the native engine takes every shape', () => {
        /** Track → bus A → master, bus A optionally sending to bus B (routed to master). */
        function busSendProject(send: Partial<Track['sends'][number]> | null, source: Partial<Track> = {}) {
            const { renderableTracks, scheduledTracks } = cleanProject();
            const busA = createTrack({
                id: 'bus-1',
                name: 'Bus A',
                kind: 'bus',
                sends: send === null ? [] : [{ busId: 'bus-b', level: 0.4, preFader: false, ...send }],
                ...source,
            });
            const busB = createTrack({ id: 'bus-b', name: 'Bus B', kind: 'bus' });
            return {
                scheduledTracks,
                frameCount: FITTING_FRAME_COUNT,
                sidechainRoutes: [],
                renderableTracks: [...renderableTracks.filter((track) => track.kind !== 'bus'), busA, busB],
            };
        }

        it.each([
            { name: 'a post-fader send from a bus to another bus', send: {}, source: {} },
            { name: 'a pre-fader send from a muted bus', send: { preFader: true }, source: { muted: true } },
            { name: 'a send at zero level that a lane may raise', send: { level: 0 }, source: {} },
            { name: 'a post-fader send from a muted bus', send: { preFader: false }, source: { muted: true } },
            { name: 'a send to a bus this render does not build', send: { busId: 'bus-gone' }, source: {} },
        ])('hands $name to the native engine', async (shape) => {
            mocks.availability = { available: true, transport: stubTransport };

            const selection = await selectOfflineRenderEngine(busSendProject(shape.send, shape.source));

            expect(selection).toEqual({ engine: 'native/offline', transport: stubTransport });
        });

        it('hands a track-origin send to a bus to the native engine', async () => {
            mocks.availability = { available: true, transport: stubTransport };
            const project = busSendProject(null);
            const [track] = project.renderableTracks;

            // The source track sends 0.5 to bus-1 and bus-1 sends nowhere.
            expect(track!.sends).toEqual([{ busId: 'bus-1', level: 0.5, preFader: false }]);
            const selection = await selectOfflineRenderEngine(project);

            expect(selection).toEqual({ engine: 'native/offline', transport: stubTransport });
        });
    });

    it('hands a project with a time-stretched clip to the native engine (#3068)', async () => {
        // The native mapper composes `playbackRate` into `ClipPlayback.playback_rate`
        // now (varispeed, not stretch), so this is no longer a gate.
        mocks.availability = { available: true, transport: stubTransport };
        const track = createTrack({
            id: 'track-a',
            name: 'Stretched A',
            clips: [
                createClip({
                    id: 'clip-a',
                    trackId: 'track-a',
                    audioBufferId: 'mat-a',
                    stretchMode: 'repitch',
                    stretchRatio: 1.5,
                }),
            ],
        });

        const selection = await selectOfflineRenderEngine({
            renderableTracks: [track],
            scheduledTracks: [track],
            frameCount: FITTING_FRAME_COUNT,
            sidechainRoutes: [],
        });

        expect(selection).toEqual({ engine: 'native/offline', transport: stubTransport });
    });

    it('hands a clip whose envelope is disabled or flat to the native engine (#2865)', async () => {
        // Only an envelope that changes what the clip sounds like costs the
        // native renderer; a disabled or all-zero one is a no-op both paths
        // agree on, and gating on it would needlessly slow every such export.
        mocks.availability = { available: true, transport: stubTransport };
        seedEnvelope('clip-off', [{ id: 'gep-1', beatOffset: 0, gainDb: -12 }], false);
        seedEnvelope('clip-flat', [{ id: 'gep-1', beatOffset: 0, gainDb: 0 }], true);
        const track = createTrack({
            id: 'track-a',
            name: 'Quiet A',
            clips: [
                createClip({ id: 'clip-off', trackId: 'track-a', audioBufferId: 'mat-a' }),
                createClip({ id: 'clip-flat', trackId: 'track-a', audioBufferId: 'mat-a', startBeat: 2 }),
            ],
        });

        const selection = await selectOfflineRenderEngine({
            renderableTracks: [track],
            scheduledTracks: [track],
            frameCount: FITTING_FRAME_COUNT,
            sidechainRoutes: [],
        });

        expect(selection).toEqual({ engine: 'native/offline', transport: stubTransport });
    });

    /**
     * The one-shot reply has an allocation bound, not a programme-length
     * ceiling: a longer export streams through the sectioned render session.
     * The u32 wire frame count is the native selection gate's remaining limit.
     */
    describe('the native frame limits', () => {
        it('hands a programme past the one-shot bound to the native sectioned render', async () => {
            mocks.availability = { available: true, transport: stubTransport };
            const frameCount = NATIVE_OFFLINE_RENDER_MAX_FRAMES + 1;

            const selection = await selectOfflineRenderEngine({ ...cleanProject(), frameCount });

            expect(selection).toEqual({ engine: 'native/offline', transport: stubTransport });
        });

        it('refuses a frame count past the wire u32, naming that real limit', async () => {
            mocks.availability = { available: true, transport: stubTransport };
            const frameCount = 0x1_0000_0000;

            const selection = await selectOfflineRenderEngine({ ...cleanProject(), frameCount });

            expect(selection).toEqual({
                engine: 'web-audio/offline',
                reason:
                    `the export is ${frameCount} frames long, past the native renderer's u32 frame-count ` +
                    `limit of ${0xffff_ffff} frames`,
                degraded: true,
            });
        });

        it('hands an export exactly at the one-shot bound to the native engine', async () => {
            mocks.availability = { available: true, transport: stubTransport };

            const selection = await selectOfflineRenderEngine({
                ...cleanProject(),
                frameCount: NATIVE_OFFLINE_RENDER_MAX_FRAMES,
            });

            expect(selection).toEqual({ engine: 'native/offline', transport: stubTransport });
        });
    });

    describe('content gates — a shape the native engine refuses degrades instead', () => {
        /**
         * One case per clause of `contentGateReason`. The expected text is the
         * clause's own vocabulary, not a paraphrase: it is what the user reads
         * on `onWarning`, so a reason quietly reworded should red.
         */
        const cases: {
            name: string;
            project: () => SelectOfflineRenderEngineInput;
            reason: string;
        }[] = [
            {
                name: 'a frozen track',
                project: () => {
                    const track = createTrack({
                        id: 'track-a',
                        name: 'Frozen A',
                        frozen: true,
                        freezeState: { status: 'frozen', frozenBufferId: 'freeze-1' },
                    });
                    return {
                        renderableTracks: [track],
                        scheduledTracks: [track],
                        frameCount: FITTING_FRAME_COUNT,
                        sidechainRoutes: [],
                    };
                },
                reason: 'track "Frozen A" is frozen and replays a pre-rendered buffer',
            },
            {
                name: 'MIDI programme',
                project: () => {
                    const track = createTrack({
                        id: 'track-a',
                        name: 'Keys A',
                        clips: [createClip({ id: 'clip-a', trackId: 'track-a', type: 'midi' })],
                    });
                    return {
                        renderableTracks: [track],
                        scheduledTracks: [track],
                        frameCount: FITTING_FRAME_COUNT,
                        sidechainRoutes: [],
                    };
                },
                reason: 'track "Keys A" plays MIDI programme',
            },
            {
                // #2865 — the native wire has no envelope vocabulary, so an
                // envelope-carrying clip bounces through the renderer that
                // draws the curve rather than printing the clip flat.
                name: 'a clip gain envelope',
                project: () => {
                    seedEnvelope('clip-env', [{ id: 'gep-1', beatOffset: 0, gainDb: -12 }], true);
                    const track = createTrack({
                        id: 'track-a',
                        name: 'Env A',
                        clips: [createClip({ id: 'clip-env', trackId: 'track-a', audioBufferId: 'mat-a' })],
                    });
                    return {
                        renderableTracks: [track],
                        scheduledTracks: [track],
                        frameCount: FITTING_FRAME_COUNT,
                        sidechainRoutes: [],
                    };
                },
                reason: 'track "Env A" plays a clip gain envelope the native render does not apply',
            },
            {
                name: 'a clip partial fade',
                project: () => {
                    const track = createTrack({
                        id: 'track-a',
                        name: 'Fade A',
                        clips: [
                            createClip({
                                id: 'clip-partial',
                                trackId: 'track-a',
                                audioBufferId: 'mat-a',
                                fadeOutBeats: 2,
                                fadeOutStartGain: 0.5,
                            }),
                        ],
                    });
                    return {
                        renderableTracks: [track],
                        scheduledTracks: [track],
                        frameCount: FITTING_FRAME_COUNT,
                        sidechainRoutes: [],
                    };
                },
                reason: 'track "Fade A" plays a clip partial fade the native render does not apply',
            },
            {
                name: 'a Knead pitch edit',
                project: () => {
                    const track = createTrack({
                        id: 'track-a',
                        name: 'Vocal A',
                        devices: [
                            {
                                id: 'knead-1',
                                name: 'Knead',
                                type: 'knead',
                                bypassed: false,
                                parameterValues: {},
                            },
                        ],
                        clips: [
                            createClip({
                                id: 'clip-knead',
                                trackId: 'track-a',
                                audioBufferId: 'mat-a',
                                kneadState: {
                                    blobs: [
                                        {
                                            id: 'blob-1',
                                            startTime: 0,
                                            endTime: 1,
                                            pitchCenterCents: 6600,
                                            originalPitchCenterCents: 6000,
                                            pitchCurveCents: [6000, 6600],
                                            voicedConfidence: 0.95,
                                        },
                                    ],
                                    retuneSpeedMs: 25,
                                    humanizePercent: 0,
                                    formantPreserve: true,
                                },
                            }),
                        ],
                    });
                    return {
                        renderableTracks: [track],
                        scheduledTracks: [track],
                        frameCount: FITTING_FRAME_COUNT,
                        sidechainRoutes: [],
                    };
                },
                reason: 'track "Vocal A" plays Knead pitch edits the native render does not apply',
            },
            {
                name: 'a region render starting inside an uncut clip fade',
                project: () => {
                    const track = createTrack({
                        id: 'track-a',
                        name: 'Fade A',
                        clips: [
                            createClip({
                                id: 'clip-trimmed-fade',
                                trackId: 'track-a',
                                audioBufferId: 'mat-a',
                                startBeat: 0,
                                endBeat: 10,
                                fadeInBeats: 4,
                            }),
                        ],
                    });
                    return {
                        renderableTracks: [track],
                        scheduledTracks: [track],
                        frameCount: FITTING_FRAME_COUNT,
                        sidechainRoutes: [],
                        regionStartBeat: 2,
                    };
                },
                reason: 'track "Fade A" starts a region render inside a clip fade the native render does not interpolate',
            },
            {
                name: 'a bus routed into a track',
                project: () => {
                    const track = createTrack({ id: 'track-a', name: 'Sum A' });
                    const bus = createTrack({
                        id: 'bus-1',
                        name: 'Feeder',
                        kind: 'bus',
                        outputId: 'track-a',
                    });
                    return {
                        renderableTracks: [track, bus],
                        scheduledTracks: [],
                        frameCount: FITTING_FRAME_COUNT,
                        sidechainRoutes: [],
                    };
                },
                reason: 'bus "Feeder" routes into a track, which the native engine refuses',
            },
            {
                name: 'a bus routed into a disabled track',
                project: () => {
                    const disabledTrack = createTrack({ id: 'track-a', name: 'Sum A', disabled: true });
                    const bus = createTrack({
                        id: 'bus-1',
                        name: 'Feeder',
                        kind: 'bus',
                        outputId: 'track-a',
                    });
                    return {
                        renderableTracks: [bus],
                        projectTracks: [disabledTrack, bus],
                        scheduledTracks: [],
                        frameCount: FITTING_FRAME_COUNT,
                        sidechainRoutes: [],
                    };
                },
                reason: 'bus "Feeder" routes into a track, which the native engine refuses',
            },
        ];

        it.each(cases)('degrades $name with its own reason', async ({ project, reason }) => {
            mocks.availability = { available: true, transport: stubTransport };

            const selection = await selectOfflineRenderEngine(project());

            expect(selection).toEqual({ engine: 'web-audio/offline', reason, degraded: true });
        });
    });

    describe('Knead pitch edits — only an edit the processor would apply gates', () => {
        const shiftedEdit: NonNullable<Track['clips'][number]['kneadState']> = {
            blobs: [
                {
                    id: 'blob-1',
                    startTime: 0,
                    endTime: 1,
                    pitchCenterCents: 6600,
                    originalPitchCenterCents: 6000,
                    pitchCurveCents: [6000, 6600],
                    voicedConfidence: 0.95,
                },
            ],
            retuneSpeedMs: 25,
            humanizePercent: 0,
            formantPreserve: true,
        };

        function trackWith(
            kneadState: Track['clips'][number]['kneadState'],
            options: { kneadDevice?: boolean; bypassed?: boolean; clipMuted?: boolean } = {}
        ): Track {
            const { kneadDevice = true, bypassed = false, clipMuted = false } = options;
            const devices: Track['devices'] = [];
            if (kneadDevice) {
                devices.push({ id: 'knead-1', name: 'Knead', type: 'knead', bypassed, parameterValues: {} });
            }
            const clip = createClip({
                id: 'clip-knead',
                trackId: 'track-a',
                audioBufferId: 'mat-a',
                muted: clipMuted,
            });
            if (kneadState) {
                clip.kneadState = kneadState;
            }
            return createTrack({
                id: 'track-a',
                name: 'Vocal A',
                devices,
                clips: [clip],
            });
        }

        it.each([
            {
                name: 'a track with no Knead device',
                track: trackWith(shiftedEdit, { kneadDevice: false }),
            },
            {
                name: 'a Knead device with no clip edit',
                track: trackWith(undefined),
            },
            {
                name: 'a Knead edit that shifts no pitch',
                track: trackWith({
                    ...shiftedEdit,
                    blobs: shiftedEdit.blobs.map((blob) => ({ ...blob, pitchCenterCents: 6000 })),
                }),
            },
            {
                name: 'a bypassed Knead device',
                track: trackWith(shiftedEdit, { bypassed: true }),
            },
            {
                name: 'a muted clip whose Knead edit is inaudible',
                track: trackWith(shiftedEdit, { clipMuted: true }),
            },
        ])('keeps native for $name', async ({ track }) => {
            mocks.availability = { available: true, transport: stubTransport };

            const selection = await selectOfflineRenderEngine({
                renderableTracks: [track],
                scheduledTracks: [track],
                frameCount: FITTING_FRAME_COUNT,
                sidechainRoutes: [],
            });

            expect(selection).toEqual({ engine: 'native/offline', transport: stubTransport });
        });
    });

    /**
     * The modulator rack and the adjustment-layer stack are web-only
     * vocabulary. One case per gate clause — each with the reason the user
     * reads on `onWarning` — plus the non-gate shapes that must keep native.
     */
    describe('modulators and adjustment layers — every layer gates, steady or moving', () => {
        const modulator = (overrides: Partial<{ name: string; enabled: boolean; mappings: unknown[] }> = {}) => ({
            name: 'LFO 1',
            enabled: true,
            mappings: [{ parameterId: 'gain' }],
            ...overrides,
        });
        const layer = (
            overrides: Partial<{
                name: string;
                enabled: boolean;
                effectType: string;
                regions: { startBeat: number; endBeat: number }[];
                affectedTrackIds: string[];
                insertionIndex: number;
            }> = {}
        ) => ({
            name: 'Trim',
            enabled: true,
            effectType: 'volume',
            regions: [],
            affectedTrackIds: [],
            insertionIndex: 0,
            ...overrides,
        });

        const cases: { name: string; input: () => SelectOfflineRenderEngineInput; reason: string }[] = [
            {
                name: 'an enabled modulator with mappings',
                input: () => ({ ...cleanProject(), modulators: [modulator()] }),
                reason: 'modulator "LFO 1" drives device parameters, which the native render does not carry',
            },
            {
                name: 'a DSP adjustment layer',
                input: () => ({ ...cleanProject(), adjustmentLayers: [layer({ effectType: 'reverb', name: 'Wide' })] }),
                reason: 'adjustment layer "Wide" routes DSP the native engine has no bus for',
            },
            {
                name: 'a moving volume layer',
                input: () => ({
                    ...cleanProject(),
                    adjustmentLayers: [layer({ name: 'Lift', regions: [{ startBeat: 0, endBeat: 4 }] })],
                }),
                reason: 'adjustment layer "Lift" moves across the export, which only the Web Audio render schedules',
            },
            {
                // The native render seeds raw track.gain and implements no
                // layer handling at all: a steady layer would print as if it
                // did not exist, so it gates like a moving one.
                name: 'a steady volume layer',
                input: () => ({ ...cleanProject(), adjustmentLayers: [layer({ name: 'Trim' })] }),
                reason: 'adjustment layer "Trim" adjusts the mix, which the native render does not apply',
            },
            {
                name: 'a steady pan layer',
                input: () => ({ ...cleanProject(), adjustmentLayers: [layer({ effectType: 'pan', name: 'Pan' })] }),
                reason: 'adjustment layer "Pan" adjusts the mix, which the native render does not apply',
            },
        ];

        it.each(cases)('degrades $name with its own reason', async ({ input, reason }) => {
            mocks.availability = { available: true, transport: stubTransport };

            const selection = await selectOfflineRenderEngine(input());

            expect(selection).toEqual({ engine: 'web-audio/offline', reason, degraded: true });
        });

        it.each([
            { name: 'a disabled modulator', modulator: modulator({ enabled: false }) },
            { name: 'a modulator without mappings', modulator: modulator({ mappings: [] }) },
        ])('hands $name to the native engine', async ({ modulator: shape }) => {
            mocks.availability = { available: true, transport: stubTransport };

            const selection = await selectOfflineRenderEngine({ ...cleanProject(), modulators: [shape] });

            expect(selection).toEqual({ engine: 'native/offline', transport: stubTransport });
        });

        it.each([
            { name: 'a disabled layer', layer: layer({ enabled: false }) },
            {
                name: 'a layer with explicit targets off every renderable track',
                layer: layer({ affectedTrackIds: ['track-gone'] }),
            },
        ])('hands $name to the native engine', async ({ layer: shape }) => {
            mocks.availability = { available: true, transport: stubTransport };

            const selection = await selectOfflineRenderEngine({ ...cleanProject(), adjustmentLayers: [shape] });

            expect(selection).toEqual({ engine: 'native/offline', transport: stubTransport });
        });

        /**
         * An implicit layer position resolves against the full ordered
         * project track list — live's `resolveAffectedTrackIds` slices that,
         * not the renderable subset. A folder track ahead of the stack shifts
         * every index: at project position 2 the layer's implicit targets are
         * [bus-1] — a renderable track, so the gate holds — while slicing the
         * renderable subset at 2 finds nothing and would hand a layer live
         * applies to the native renderer that ignores it.
         */
        it('resolves an implicit layer position against the full project track list', async () => {
            mocks.availability = { available: true, transport: stubTransport };

            const selection = await selectOfflineRenderEngine({
                ...cleanProject(),
                projectTrackIds: ['folder-1', 'track-a', 'bus-1'],
                adjustmentLayers: [layer({ insertionIndex: 2 })],
            });

            expect(selection).toEqual({
                engine: 'web-audio/offline',
                reason: 'adjustment layer "Trim" adjusts the mix, which the native render does not apply',
                degraded: true,
            });
        });

        it('hands a layer whose implicit targets miss every renderable track to the native engine', async () => {
            mocks.availability = { available: true, transport: stubTransport };

            const selection = await selectOfflineRenderEngine({
                ...cleanProject(),
                projectTrackIds: ['folder-1', 'track-a', 'bus-1'],
                adjustmentLayers: [layer({ insertionIndex: 3 })],
            });

            expect(selection).toEqual({ engine: 'native/offline', transport: stubTransport });
        });
    });

    /**
     * #3776 — a chain made only of native built-in bodies renders natively;
     * every other chain names the device that keeps it on Web Audio. One case
     * per exclusion, each with the reason the user reads on `onWarning`.
     */
    describe('device chains — native bodies render natively, anything else names its device', () => {
        function device(overrides: Partial<Device> & Pick<Device, 'id' | 'type'>): Device {
            return { name: overrides.type, bypassed: false, parameterValues: {}, ...overrides };
        }

        function chainedTrack(name: string, devices: Device[]): Track {
            return createTrack({
                id: 'track-a',
                name,
                devices,
                clips: [createClip({ id: 'clip-a', trackId: 'track-a', audioBufferId: 'mat-a' })],
            });
        }

        it('hands an audio track carrying a native built-in body to the native engine', async () => {
            mocks.availability = { available: true, transport: stubTransport };
            const track = chainedTrack('Glued A', [
                device({ id: 'glue-1', type: 'gluten', parameterValues: { inputGain: 0 } }),
            ]);

            const selection = await selectOfflineRenderEngine({
                renderableTracks: [track],
                scheduledTracks: [track],
                frameCount: FITTING_FRAME_COUNT,
                sidechainRoutes: [],
            });

            expect(selection).toEqual({ engine: 'native/offline', transport: stubTransport });
        });

        const cases: { name: string; devices: Device[]; keyedDeviceId?: string; reason: string }[] = [
            {
                name: 'a hosted plugin',
                devices: [device({ id: 'plug-1', type: 'external-plugin', externalInstanceId: 'instance-1' })],
                reason: 'track "Chained A" carries device "external-plugin", which the native render has no body for',
            },
            {
                name: 'a Crumbs sampler',
                devices: [device({ id: 'crumbs-1', type: 'builtin-crumbs' })],
                reason: 'track "Chained A" carries device "builtin-crumbs", which the native render has no body for',
            },
            {
                // Bypassed, and still gated: the gate stays conservative.
                name: 'a bypassed Web Audio-only built-in behind a native body',
                devices: [
                    device({ id: 'glue-1', type: 'gluten' }),
                    device({ id: 'flanger-1', type: 'builtin-flanger', bypassed: true }),
                ],
                reason: 'track "Chained A" carries device "builtin-flanger", which the native render has no body for',
            },
            {
                name: 'an instrument the engine has a body for',
                devices: [device({ id: 'toaster-1', type: 'toaster' })],
                reason: 'track "Chained A" carries instrument "toaster", which renders through Web Audio',
            },
            {
                name: 'a native body keyed by a sidechain',
                devices: [device({ id: 'glue-1', type: 'gluten' })],
                keyedDeviceId: 'glue-1',
                reason: 'track "Chained A" carries device "gluten" keyed by a sidechain, which the native render does not wire',
            },
            {
                // The digest words in the record are the only marker the
                // selection sees: they mean the device is running a real
                // imported .nam model (#3774), which the numeric-record-built
                // native body cannot load — it would sound the substitute.
                name: 'a Grinder running an imported neural model',
                devices: [
                    device({
                        id: 'grind-1',
                        type: 'grinder',
                        parameterValues: { neuralModelMode: 1, neuralCustomModelDigest0: 1234 },
                    }),
                ],
                reason: 'track "Chained A" carries device "grinder" running an imported neural model, which the native render cannot load',
            },
            {
                name: 'a Grinder carrying partial digest words (Digest1..3 without Digest0) with case-folded type',
                devices: [
                    device({
                        id: 'grind-partial',
                        type: 'Grinder',
                        parameterValues: { neuralModelMode: 1, neuralCustomModelDigest2: 5678 },
                    }),
                ],
                reason: 'track "Chained A" carries device "Grinder" running an imported neural model, which the native render cannot load',
            },
            {
                name: 'a bypassed Grinder carrying a partial digest word',
                devices: [
                    device({
                        id: 'grind-bypassed',
                        type: 'grinder',
                        bypassed: true,
                        parameterValues: { neuralModelMode: 1, neuralCustomModelDigest3: 9012 },
                    }),
                ],
                reason: 'track "Chained A" carries device "grinder" running an imported neural model, which the native render cannot load',
            },
            {
                name: 'a legacy scalar-only imported Grinder without digest words',
                devices: [
                    device({
                        id: 'grind-legacy',
                        type: 'grinder',
                        parameterValues: {
                            neuralModelMode: 1,
                            neuralCustomTier: 0,
                            neuralCustomInputDrive: 1.2,
                            neuralCustomAsymmetry: 0.1,
                            neuralCustomOutputTrim: 0.9,
                            neuralCustomContourMix: 0.3,
                            neuralCustomLstmBias: 0.05,
                        },
                    }),
                ],
                reason: 'track "Chained A" carries device "grinder" running an imported neural model, which the native render cannot load',
            },
            {
                name: 'a Grinder carrying a non-numeric digest word alongside imported mode',
                devices: [
                    device({
                        id: 'grind-non-numeric-digest',
                        type: 'grinder',
                        parameterValues: {
                            neuralModelMode: 1,
                            neuralCustomModelDigest0: '0102' as unknown as number,
                        },
                    }),
                ],
                reason: 'track "Chained A" carries device "grinder" running an imported neural model, which the native render cannot load',
            },
        ];

        it('hands a built-in Grinder (including one with stale additive digest words) and a Grinder with no digest or legacy scalar profile to the native engine', async () => {
            mocks.availability = { available: true, transport: stubTransport };
            const track = chainedTrack('Chained A', [
                device({ id: 'grind-1', type: 'grinder', parameterValues: { neuralModelMode: 1 } }),
                device({
                    id: 'grind-builtin',
                    type: 'grinder',
                    parameterValues: { neuralModelMode: 0, neuralModelSlot: 2 },
                }),
                device({
                    id: 'grind-reverted-builtin',
                    type: 'grinder',
                    parameterValues: {
                        neuralModelMode: 0,
                        neuralModelSlot: 2,
                        neuralCustomModelDigest0: 0x0102,
                        neuralCustomModelDigest1: 0x0304,
                    },
                }),
                device({
                    id: 'grind-incomplete-legacy-scalars',
                    type: 'grinder',
                    parameterValues: {
                        neuralModelMode: 1,
                        neuralCustomTier: 0,
                        neuralCustomInputDrive: 1.2,
                        neuralCustomAsymmetry: 0.1,
                        neuralCustomOutputTrim: 0.9,
                        neuralCustomContourMix: 0.3,
                    },
                }),
                device({
                    id: 'grind-non-finite-legacy-scalars',
                    type: 'grinder',
                    parameterValues: {
                        neuralModelMode: 1,
                        neuralCustomTier: 0,
                        neuralCustomInputDrive: 1.2,
                        neuralCustomAsymmetry: 0.1,
                        neuralCustomOutputTrim: 0.9,
                        neuralCustomContourMix: 0.3,
                        neuralCustomLstmBias: Number.NaN,
                    },
                }),
                device({
                    id: 'grind-non-numeric-legacy-scalars',
                    type: 'grinder',
                    parameterValues: {
                        neuralModelMode: 1,
                        neuralCustomTier: 0,
                        neuralCustomInputDrive: 1.2,
                        neuralCustomAsymmetry: 0.1,
                        neuralCustomOutputTrim: 0.9,
                        neuralCustomContourMix: 0.3,
                        neuralCustomLstmBias: '0.05' as unknown as number,
                    },
                }),
                device({
                    id: 'grind-mode-boundary-0-5-digest',
                    type: 'grinder',
                    parameterValues: {
                        neuralModelMode: 0.5,
                        neuralCustomModelDigest0: 0x0102,
                        neuralCustomModelDigest1: 0x0304,
                        neuralCustomModelDigest2: 0x0506,
                        neuralCustomModelDigest3: 0x0708,
                    },
                }),
                device({
                    id: 'grind-mode-boundary-0-5-scalars',
                    type: 'grinder',
                    parameterValues: {
                        neuralModelMode: 0.5,
                        neuralCustomTier: 0,
                        neuralCustomInputDrive: 1.2,
                        neuralCustomAsymmetry: 0.1,
                        neuralCustomOutputTrim: 0.9,
                        neuralCustomContourMix: 0.3,
                        neuralCustomLstmBias: 0.05,
                    },
                }),
                device({
                    id: 'grind-mode-nan-digest',
                    type: 'grinder',
                    parameterValues: {
                        neuralModelMode: Number.NaN,
                        neuralCustomModelDigest0: 0x0102,
                        neuralCustomModelDigest1: 0x0304,
                        neuralCustomModelDigest2: 0x0506,
                        neuralCustomModelDigest3: 0x0708,
                    },
                }),
                device({
                    id: 'grind-mode-nan-scalars',
                    type: 'grinder',
                    parameterValues: {
                        neuralModelMode: Number.NaN,
                        neuralCustomTier: 0,
                        neuralCustomInputDrive: 1.2,
                        neuralCustomAsymmetry: 0.1,
                        neuralCustomOutputTrim: 0.9,
                        neuralCustomContourMix: 0.3,
                        neuralCustomLstmBias: 0.05,
                    },
                }),
                device({
                    id: 'grind-cleared-digest-only',
                    type: 'grinder',
                    parameterValues: {
                        neuralModelMode: 1,
                        neuralCustomModelDigest0: -1,
                        neuralCustomModelDigest1: -1,
                        neuralCustomModelDigest2: -1,
                        neuralCustomModelDigest3: -1,
                    },
                }),
                device({
                    id: 'gluten-with-imported-digest',
                    type: 'gluten',
                    parameterValues: {
                        neuralModelMode: 1,
                        neuralCustomModelDigest0: 0x0102,
                        neuralCustomModelDigest1: 0x0304,
                    },
                }),
                device({
                    id: 'gluten-with-imported-legacy-scalars',
                    type: 'gluten',
                    parameterValues: {
                        neuralModelMode: 1,
                        neuralCustomTier: 0,
                        neuralCustomInputDrive: 1.2,
                        neuralCustomAsymmetry: 0.1,
                        neuralCustomOutputTrim: 0.9,
                        neuralCustomContourMix: 0.3,
                        neuralCustomLstmBias: 0.05,
                    },
                }),
                device({
                    id: 'grind-string-mode-digest',
                    type: 'grinder',
                    parameterValues: {
                        neuralModelMode: '1' as unknown as number,
                        neuralCustomModelDigest0: 0x0102,
                        neuralCustomModelDigest1: 0x0304,
                    },
                }),
                device({
                    id: 'grind-string-mode-scalars',
                    type: 'grinder',
                    parameterValues: {
                        neuralModelMode: '1' as unknown as number,
                        neuralCustomTier: 0,
                        neuralCustomInputDrive: 1.2,
                        neuralCustomAsymmetry: 0.1,
                        neuralCustomOutputTrim: 0.9,
                        neuralCustomContourMix: 0.3,
                        neuralCustomLstmBias: 0.05,
                    },
                }),
            ]);

            const selection = await selectOfflineRenderEngine({
                renderableTracks: [track],
                scheduledTracks: [track],
                frameCount: FITTING_FRAME_COUNT,
                sidechainRoutes: [],
            });

            expect(selection).toEqual({ engine: 'native/offline', transport: stubTransport });
        });

        it.each(cases)('degrades $name with its own reason', async ({ devices, keyedDeviceId, reason }) => {
            mocks.availability = { available: true, transport: stubTransport };
            const track = chainedTrack('Chained A', devices);

            const selection = await selectOfflineRenderEngine({
                renderableTracks: [track],
                scheduledTracks: [track],
                frameCount: FITTING_FRAME_COUNT,
                sidechainRoutes: keyedDeviceId === undefined ? [] : [{ targetDeviceId: keyedDeviceId }],
            });

            expect(selection).toEqual({ engine: 'web-audio/offline', reason, degraded: true });
        });
    });

    describe('hosted plugins — a loaded effect or instrument renders natively, anything else keeps its route (#4592, #6777)', () => {
        const hostedReverb: Device = {
            id: 'plug-1',
            name: 'Valhalla',
            type: 'external-plugin',
            bypassed: false,
            parameterValues: {},
            externalPluginId: 'valhalla',
            externalInstanceId: 'instance-1',
        };

        function hostedTrack(devices: Device[] = [hostedReverb]): Track {
            return createTrack({
                id: 'track-a',
                name: 'Vocals',
                devices,
                clips: [createClip({ id: 'clip-a', trackId: 'track-a', audioBufferId: 'mat-a' })],
            });
        }

        function runtime(overrides: Partial<NativeOfflineHostedRuntime> = {}): NativeOfflineHostedRuntime {
            return {
                loadedInstanceIds: new Set(['instance-1']),
                onDesktopRuntime: true,
                pluginKind: () => 'effect',
                ...overrides,
            };
        }

        function select(track: Track, hostedPluginRuntime: NativeOfflineHostedRuntime, keyedDeviceId?: string) {
            return selectOfflineRenderEngine({
                renderableTracks: [track],
                scheduledTracks: [track],
                frameCount: FITTING_FRAME_COUNT,
                sidechainRoutes: keyedDeviceId === undefined ? [] : [{ targetDeviceId: keyedDeviceId }],
                hostedPluginRuntime,
            });
        }

        beforeEach(() => {
            mocks.availability = { available: true, transport: stubTransport };
        });

        afterEach(() => {
            pluginScanStore.set(defaultPluginScanState);
        });

        it('hands a loaded hosted effect to the native engine', async () => {
            expect(await select(hostedTrack(), runtime())).toEqual({
                engine: 'native/offline',
                transport: stubTransport,
            });
        });

        it('hands a loaded hosted effect beside a native built-in to the native engine', async () => {
            const gluten: Device = {
                id: 'glue-1',
                name: 'Gluten',
                type: 'gluten',
                bypassed: false,
                parameterValues: {},
            };

            expect(await select(hostedTrack([gluten, hostedReverb]), runtime())).toEqual({
                engine: 'native/offline',
                transport: stubTransport,
            });
        });

        it('selects the native renderer and retains rack order for an attached hosted effect and stock EQ', async () => {
            const eq: Device = {
                id: 'eq-1',
                name: 'EQ',
                type: 'builtin-eq',
                bypassed: false,
                parameterValues: { 'eq-high-gain': 12 },
            };
            const track = hostedTrack([hostedReverb, eq]);
            const hostedRuntime = runtime();

            expect(await select(track, hostedRuntime)).toEqual({
                engine: 'native/offline',
                transport: stubTransport,
            });
            expect(nativeOfflineDeviceEntries(track, hostedRuntime)).toEqual([
                { deviceId: hostedReverb.id, deviceType: hostedReverb.type, externalInstanceId: 'instance-1' },
                { deviceId: eq.id, deviceType: eq.type },
            ]);
        });

        const degraded: { name: string; runtime: NativeOfflineHostedRuntime; keyed?: boolean; reason: string }[] = [
            {
                name: 'a loaded hosted plugin the scan holds no kind for',
                runtime: runtime({ pluginKind: () => null }),
                reason: 'track "Vocals" carries hosted plugin "Valhalla", which the plugin scan records no kind for',
            },
            {
                // Unchanged from before: nothing loaded, a pass-through live.
                name: 'a hosted device with nothing loaded',
                runtime: runtime({ loadedInstanceIds: new Set() }),
                reason: 'track "Vocals" carries device "external-plugin", which the native render has no body for',
            },
            {
                // The browser build's stub writes a snapshot that never sounds.
                name: 'a hosted device whose snapshot is the browser build’s',
                runtime: runtime({ onDesktopRuntime: false }),
                reason: 'track "Vocals" carries device "external-plugin", which the native render has no body for',
            },
            {
                name: 'a loaded hosted effect keyed by a sidechain',
                runtime: runtime(),
                keyed: true,
                reason: 'track "Vocals" carries device "external-plugin" keyed by a sidechain, which the native render does not wire',
            },
        ];

        it.each(degraded)('degrades $name', async ({ runtime: hostedRuntime, keyed, reason }) => {
            const selection = await select(hostedTrack(), hostedRuntime, keyed === true ? hostedReverb.id : undefined);

            expect(selection).toEqual({ engine: 'web-audio/offline', reason, degraded: true });
        });

        // The selection and the programme must admit one set: a device the
        // selection sends native that the programme stamps no lane for would
        // print without its automation, and the reverse prints lanes for a
        // device the engine never built.
        const admissionCases: { name: string; runtime: NativeOfflineHostedRuntime }[] = [
            { name: 'a loaded effect', runtime: runtime() },
            { name: 'a loaded instrument', runtime: runtime({ pluginKind: () => 'instrument' }) },
            { name: 'an unknown kind', runtime: runtime({ pluginKind: () => null }) },
            { name: 'nothing loaded', runtime: runtime({ loadedInstanceIds: new Set() }) },
            { name: 'a browser snapshot', runtime: runtime({ onDesktopRuntime: false }) },
        ];

        it.each(admissionCases)(
            'admits $name to the native render exactly when the programme stamps it',
            async ({ runtime: hostedRuntime }) => {
                const track = hostedTrack();
                const selection = await select(track, hostedRuntime);
                const stamped = nativeOfflineDeviceEntries(track, hostedRuntime).some(
                    (entry) => entry.deviceId === hostedReverb.id && entry.externalInstanceId === 'instance-1'
                );

                expect(selection.engine === 'native/offline').toBe(stamped);
            }
        );

        describe('a MIDI track played by a hosted instrument', () => {
            function plugin(id: string, name: string, externalPluginId: string): Device {
                return { ...hostedReverb, id, name, externalPluginId, externalInstanceId: `instance-${id}` };
            }
            const instrumentA = plugin('a', 'Synth', 'synth-a');
            const instrumentB = plugin('b', 'Other', 'synth-b');
            const effectDevice = plugin('fx', 'Verb', 'verb');
            const unknownDevice = plugin('u', 'Mystery', 'mystery');
            const toaster: Device = {
                id: 'toaster-1',
                name: 'Toaster',
                type: 'toaster',
                bypassed: false,
                parameterValues: {},
            };
            const gluten: Device = {
                id: 'glue-1',
                name: 'Gluten',
                type: 'gluten',
                bypassed: false,
                parameterValues: {},
            };
            const scanKinds: Record<string, 'instrument' | 'effect'> = {
                'synth-a': 'instrument',
                'synth-b': 'instrument',
                verb: 'effect',
            };

            function midiTrack(devices: Device[]): Track {
                return createTrack({
                    id: 'track-m',
                    name: 'Keys',
                    kind: 'midi',
                    devices,
                    clips: [createClip({ id: 'clip-m', trackId: 'track-m', type: 'midi' })],
                });
            }

            function loadedRuntime(devices: Device[]): NativeOfflineHostedRuntime {
                return runtime({
                    loadedInstanceIds: new Set(devices.flatMap((device) => device.externalInstanceId ?? [])),
                    pluginKind: ({ externalPluginId }) => scanKinds[externalPluginId ?? ''] ?? null,
                });
            }

            const NATIVE = 'native/offline';
            const WEB = 'web-audio/offline';
            type Case = {
                name: string;
                devices: Device[];
                /** The devices whose instance is loaded; the rest sit on the chain with nothing loaded. */
                loaded: Device[];
            };
            const nativeCases: Case[] = [
                {
                    name: 'a loaded hosted instrument first',
                    devices: [instrumentA],
                    loaded: [instrumentA],
                },
                {
                    name: 'a loaded hosted instrument then an effect',
                    devices: [instrumentA, gluten],
                    loaded: [instrumentA],
                },
                {
                    name: 'two loaded hosted instruments',
                    devices: [instrumentA, instrumentB],
                    loaded: [instrumentA, instrumentB],
                },
            ];
            const webCases: (Case & { reason: string })[] = [
                {
                    name: 'a loaded hosted instrument behind a loaded hosted effect',
                    devices: [effectDevice, instrumentA],
                    loaded: [effectDevice, instrumentA],
                    reason: 'track "Keys" plays MIDI programme',
                },
                {
                    name: 'a built-in instrument',
                    devices: [toaster],
                    loaded: [],
                    reason: 'track "Keys" carries instrument "toaster", which renders through Web Audio',
                },
                {
                    name: 'a hosted instrument after a built-in instrument',
                    devices: [toaster, instrumentA],
                    loaded: [instrumentA],
                    reason: 'track "Keys" carries instrument "toaster", which renders through Web Audio',
                },
                {
                    name: 'a hosted plugin the scan holds no kind for',
                    devices: [unknownDevice],
                    loaded: [unknownDevice],
                    reason: 'track "Keys" carries hosted plugin "Mystery", which the plugin scan records no kind for',
                },
                {
                    name: 'a hosted instrument with nothing loaded',
                    devices: [instrumentA],
                    loaded: [],
                    reason: 'track "Keys" carries device "external-plugin", which the native render has no body for',
                },
            ];

            it.each(nativeCases)('selects the native render for $name', async ({ devices, loaded }) => {
                const selection = await select(midiTrack(devices), loadedRuntime(loaded));

                expect(selection).toEqual({ engine: NATIVE, transport: stubTransport });
            });

            it.each(webCases)('keeps Web Audio for $name', async ({ devices, loaded, reason }) => {
                const selection = await select(midiTrack(devices), loadedRuntime(loaded));

                expect(selection).toEqual({ engine: WEB, reason, degraded: true });
            });
        });

        it('reads a plugin’s kind from the scan the native chain splices on', () => {
            const scanned = (id: string, category: string) => ({
                id,
                name: id,
                vendor: 'v',
                format: 'clap',
                category,
                path: `/plugins/${id}.clap`,
                version: '1',
                descriptor_id: id,
                num_inputs: 2,
                num_outputs: 2,
                num_parameters: 0,
                has_custom_ui: false,
            });
            pluginScanStore.set({
                ...defaultPluginScanState,
                scannedPlugins: [scanned('synth', 'instrument'), scanned('verb', 'reverb'), scanned('fx', '')],
            });

            expect(readScannedPluginKind({ externalPluginId: 'synth' })).toBe('instrument');
            expect(readScannedPluginKind({ externalPluginId: 'verb' })).toBe('effect');
            expect(readScannedPluginKind({ externalPluginId: 'fx' })).toBe('effect');
            expect(readScannedPluginKind({ externalPluginId: 'never-scanned' })).toBeNull();
            expect(
                readScannedPluginKind({ externalPluginId: 'old-path-id', externalPluginPortableId: 'clap:synth' })
            ).toBe('instrument');
        });
    });

    describe('the reason reaches the user', () => {
        const emptyMidi: NonNullable<MidiStoreState> = {
            probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
            notesByClipId: {},
            ccByClipId: {},
            pitchBendByClipId: {},
        };

        beforeEach(() => {
            const harness = createNullTestRenderHarness();
            vi.stubGlobal('OfflineAudioContext', harness.OfflineAudioContext);
            mocks.renderContext = {
                tracks: { tracks: [] } as unknown as TrackStoreState,
                midi: emptyMidi,
                transport: { masterGain: 80 } as TransportState,
                defaultTempo: 120,
                changes: [],
                startBeat: 0,
                durationSeconds: 0.5,
                regionEndSeconds: 0.5,
                tailSeconds: 0,
                projectMidiEvents: ({ events }) => events,
                selectMidiEventProbability: () => true,
                projectChordPitch: ({ pitch }) => pitch,
                projectPpqEndpoints: ({ startPpq, endPpq, sampleRate }) => {
                    const startSeconds = startPpq * 0.5;
                    const endSeconds = endPpq * 0.5;
                    return {
                        startSamples: startSeconds * sampleRate,
                        endSamples: endSeconds * sampleRate,
                        durationSamples: (endSeconds - startSeconds) * sampleRate,
                        startSeconds,
                        endSeconds,
                        durationSeconds: endSeconds - startSeconds,
                    };
                },
                processYeastMidi: null,
                resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
                evaluateAutomationValue: null,
            } satisfies OfflineRenderContext;
        });

        afterEach(() => {
            vi.unstubAllGlobals();
        });

        it('warns on a degraded desktop export and still delivers the file', async () => {
            mocks.availability = {
                available: false,
                reason: 'native graph commands unavailable: addon not loaded',
                runtime: 'desktop',
            };
            const warnings: string[] = [];

            const buffer = await renderOffline({
                durationBeats: 1,
                sampleRate: 44_100,
                onWarning: (message) => warnings.push(message),
            });

            expect(warnings).toContain(
                'Desktop export fell back to the Web Audio renderer: ' +
                    'native graph commands unavailable: addon not loaded'
            );
            expect(buffer.length).toBeGreaterThan(0);
        });

        it('says nothing about the renderer in a browser, where Web Audio is the platform', async () => {
            const warnings: string[] = [];

            await renderOffline({
                durationBeats: 1,
                sampleRate: 44_100,
                onWarning: (message) => warnings.push(message),
            });

            expect(warnings.filter((message) => message.includes('Web Audio renderer'))).toEqual([]);
        });
    });

    describe('MIDI output routing gates', () => {
        const hostedSynth: Device = {
            id: 'synth-1',
            name: 'Synth',
            type: 'external-plugin',
            bypassed: false,
            parameterValues: {},
            externalPluginId: 'synth-a',
            externalInstanceId: 'inst-synth-a',
        };
        const hostedRuntime: NativeOfflineHostedRuntime = {
            loadedInstanceIds: new Set(['inst-synth-a']),
            onDesktopRuntime: true,
            pluginKind: ({ externalPluginId }) => (externalPluginId === 'synth-a' ? 'instrument' : null),
        };

        it('admits a MIDI track routed to a hosted instrument destination to the native render', async () => {
            mocks.availability = { available: true, transport: stubTransport };
            const source = createTrack({
                id: 'src',
                name: 'Source',
                kind: 'midi',
                midiOutputTrackId: 'dest',
                clips: [createClip({ id: 'c1', trackId: 'src', type: 'midi' })],
            });
            const destination = createTrack({
                id: 'dest',
                name: 'Dest',
                kind: 'midi',
                devices: [hostedSynth],
            });

            const selection = await selectOfflineRenderEngine({
                renderableTracks: [source, destination],
                scheduledTracks: [source, destination],
                frameCount: FITTING_FRAME_COUNT,
                sidechainRoutes: [],
                hostedPluginRuntime: hostedRuntime,
            });

            expect(selection).toEqual({ engine: 'native/offline', transport: stubTransport });
        });

        it('degrades to Web Audio when a routed MIDI source routes to a non-hosted destination', async () => {
            mocks.availability = { available: true, transport: stubTransport };
            const source = createTrack({
                id: 'src',
                name: 'Source',
                kind: 'midi',
                midiOutputTrackId: 'dest',
                clips: [createClip({ id: 'c1', trackId: 'src', type: 'midi' })],
            });
            const destination = createTrack({
                id: 'dest',
                name: 'Dest',
                kind: 'midi',
                devices: [],
            });

            const selection = await selectOfflineRenderEngine({
                renderableTracks: [source, destination],
                scheduledTracks: [source, destination],
                frameCount: FITTING_FRAME_COUNT,
                sidechainRoutes: [],
                hostedPluginRuntime: hostedRuntime,
            });

            expect(selection).toEqual({
                engine: 'web-audio/offline',
                reason: 'track "Source" plays MIDI programme',
                degraded: true,
            });
        });

        it('does not degrade when a routed MIDI source has a broken or disabled destination (plays silence)', async () => {
            mocks.availability = { available: true, transport: stubTransport };
            const source = createTrack({
                id: 'src',
                name: 'Source',
                kind: 'midi',
                midiOutputTrackId: 'missing-dest',
                clips: [createClip({ id: 'c1', trackId: 'src', type: 'midi' })],
            });

            const selection = await selectOfflineRenderEngine({
                renderableTracks: [source],
                scheduledTracks: [source],
                frameCount: FITTING_FRAME_COUNT,
                sidechainRoutes: [],
                hostedPluginRuntime: hostedRuntime,
            });

            expect(selection).toEqual({ engine: 'native/offline', transport: stubTransport });
        });

        it('degrades to Web Audio when an unsoloed routed source feeds a soloed Web Audio destination track', async () => {
            mocks.availability = { available: true, transport: stubTransport };
            const source = createTrack({
                id: 'src',
                name: 'Source',
                kind: 'midi',
                soloed: false,
                midiOutputTrackId: 'dest',
                clips: [createClip({ id: 'c1', trackId: 'src', type: 'midi' })],
            });
            const destination = createTrack({
                id: 'dest',
                name: 'Soloed Dest',
                kind: 'midi',
                soloed: true,
                devices: [],
                clips: [],
            });

            const selection = await selectOfflineRenderEngine({
                renderableTracks: [source, destination],
                scheduledTracks: [destination],
                frameCount: FITTING_FRAME_COUNT,
                sidechainRoutes: [],
                hostedPluginRuntime: hostedRuntime,
            });

            expect(selection).toEqual({
                engine: 'web-audio/offline',
                reason: 'track "Source" plays MIDI programme',
                degraded: true,
            });
        });

        it('keeps audio-clip gates off MIDI-only sources while gating their MIDI programme', async () => {
            mocks.availability = { available: true, transport: stubTransport };
            seedEnvelope('clip-audio', [{ id: 'gep-1', beatOffset: 0, gainDb: -12 }], true);
            const source = createTrack({
                id: 'src',
                name: 'Source',
                kind: 'midi',
                midiOutputTrackId: 'dest',
                clips: [
                    createClip({ id: 'clip-midi', trackId: 'src', type: 'midi' }),
                    createClip({ id: 'clip-audio', trackId: 'src', audioBufferId: 'mat-a' }),
                ],
            });
            const destination = createTrack({
                id: 'dest',
                name: 'Dest',
                kind: 'midi',
                devices: [hostedSynth],
                clips: [],
            });

            const selection = await selectOfflineRenderEngine({
                renderableTracks: [destination],
                scheduledTracks: [destination],
                midiProgrammeTracks: [source, destination],
                frameCount: FITTING_FRAME_COUNT,
                sidechainRoutes: [],
                hostedPluginRuntime: hostedRuntime,
            });

            expect(selection).toEqual({ engine: 'native/offline', transport: stubTransport });
        });
    });
});
