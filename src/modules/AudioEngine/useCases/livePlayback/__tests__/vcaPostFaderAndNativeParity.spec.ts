import { describe, expect, it, vi } from 'vitest';

import { deriveVcaMultiplier, findActiveVcaTrack, type Track } from '#/modules/Arrangement/stores';

import { TrackNode } from '../../../engine/TrackNode';
import { type AudioGraphCommand } from '../../../models/AudioGraphBackend';
import { serializeAudioGraphCommand } from '../../../repositories/nativeGraph/serializeAudioGraphCommand';
import { compileAudioGraphTopology } from '../../compileAudioGraphTopology';
import { buildNativeOfflineGraphCommands } from '../../offlineRender/buildNativeOfflineGraphCommands';
import { createWebAudioOfflineBackend } from '../../offlineRender/createWebAudioOfflineBackend';
import { resolvePrintReachability } from '../../offlineRender/resolvePrintReachability';
import { changedStripControls } from '../changedStripControls';
import { liveAutomationTargetKey } from '../liveAutomationTargetKey';
import { projectLiveAutomationWrites } from '../projectLiveAutomationWrites';
import { projectLiveGraphTopology } from '../projectLiveGraphTopology';

function makeTrack(overrides: Partial<Track> & Pick<Track, 'id' | 'name' | 'kind'>): Track {
    return {
        color: '#888888',
        gain: 1,
        pan: 0,
        muted: false,
        soloed: false,
        soloSafe: false,
        armed: false,
        inputMonitoring: 'off',
        inputId: null,
        outputId: 'master',
        parentId: null,
        collapsed: false,
        hidden: false,
        disabled: false,
        vcaGroupId: null,
        automationMode: 'read',
        clips: [],
        devices: [],
        sends: [],
        midiFx: [],
        freezeState: { status: 'unfrozen' },
        ...overrides,
    } as Track;
}

function makeMockAudioParam(initial = 1) {
    return {
        value: initial,
        setValueAtTime: vi.fn(function (this: { value: number }, v: number) {
            this.value = v;
        }),
        linearRampToValueAtTime: vi.fn(function (this: { value: number }, v: number) {
            this.value = v;
        }),
        setTargetAtTime: vi.fn(function (this: { value: number }, v: number) {
            this.value = v;
        }),
        cancelScheduledValues: vi.fn(),
    };
}

function makeMockAudioContext() {
    const connections: Array<{ from: unknown; to: unknown }> = [];
    const makeGain = () => {
        const node = {
            gain: makeMockAudioParam(1),
            channelCount: 2,
            channelCountMode: 'max',
            channelInterpretation: 'speakers',
            numberOfInputs: 1,
            connect: vi.fn((dest: unknown) => {
                connections.push({ from: node, to: dest });
                return dest;
            }),
            disconnect: vi.fn(),
        };
        return node;
    };
    const makePanner = () => {
        const node = {
            pan: makeMockAudioParam(0),
            connect: vi.fn((dest: unknown) => {
                connections.push({ from: node, to: dest });
                return dest;
            }),
            disconnect: vi.fn(),
        };
        return node;
    };
    const makeAnalyser = () => {
        const node = {
            fftSize: 256,
            smoothingTimeConstant: 0.8,
            getFloatTimeDomainData: vi.fn(),
            connect: vi.fn((dest: unknown) => {
                connections.push({ from: node, to: dest });
                return dest;
            }),
            disconnect: vi.fn(),
        };
        return node;
    };
    const makeSplitter = () => {
        const node = {
            connect: vi.fn((dest: unknown) => {
                connections.push({ from: node, to: dest });
                return dest;
            }),
            disconnect: vi.fn(),
        };
        return node;
    };
    const context = {
        currentTime: 2,
        sampleRate: 48_000,
        createGain: vi.fn(makeGain),
        createStereoPanner: vi.fn(makePanner),
        createAnalyser: vi.fn(makeAnalyser),
        createChannelSplitter: vi.fn(makeSplitter),
    } as unknown as AudioContext;
    return { context, connections };
}

describe('VCA post-fader stage and native graph parity', () => {
    it('wires TrackNode vcaGainNode post-fader so preFaderSendGate stays upstream and faderNode is untouched', () => {
        const { context, connections } = makeMockAudioContext();
        const masterGainNode = context.createGain();
        const node = new TrackNode('t1', {
            context,
            masterGainNode,
            getBusGainNode: () => undefined,
            getTrackGainNode: () => undefined,
            getSendsForTrack: () => [],
            pendingDevicePromises: new Set(),
            readinessDiagnostics: {
                beginLoad: vi.fn(),
                markNodeReady: vi.fn(),
                markGraphReady: vi.fn(),
                markContentReady: vi.fn(),
                markPlayableReady: vi.fn(),
                markFailed: vi.fn(),
                cancel: vi.fn(),
                removeDevice: vi.fn(),
                reset: vi.fn(),
                snapshot: vi.fn(),
            } as never,
            collaborators: {} as never,
        });

        expect(connections).toContainEqual({ from: node.strip.preFaderTap, to: node.strip.preFaderSendGate });
        expect(connections).toContainEqual({ from: node.strip.preFaderTap, to: node.strip.faderNode });
        expect(connections).toContainEqual({ from: node.strip.faderNode, to: node.strip.vcaGainNode });
        expect(connections).toContainEqual({ from: node.strip.vcaGainNode, to: node.strip.postFaderGain });

        node.setGain(0.75);
        node.setVcaMultiplier(0.5);
        expect(node.strip.faderNode.gain.setTargetAtTime).toHaveBeenCalledWith(0.75, 2, 0.01);
        expect(node.strip.vcaGainNode.gain.setTargetAtTime).toHaveBeenCalledWith(0.5, 2, 0.01);

        node.scheduleVcaMultiplierAutomation(0.25, 2.5);
        expect(node.strip.vcaGainNode.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0.25, 2.5);

        node.cancelAutomationRamps();
        expect(node.strip.vcaGainNode.gain.cancelScheduledValues).toHaveBeenCalledWith(2);

        node.rebuildChain();
        expect(node.strip.vcaGainNode.disconnect).toHaveBeenCalled();

        if (node.strip.meterNode && !('close' in node.strip.meterNode.port)) {
            (node.strip.meterNode.port as unknown as { close: () => void }).close = vi.fn();
        }
        node.dispose();
        expect(node.strip.vcaGainNode.disconnect).toHaveBeenCalledTimes(2);
    });

    it('excludes VCA tracks from compileAudioGraphTopology audio nodes', () => {
        const result = compileAudioGraphTopology({
            tracks: [
                makeTrack({ id: 'vca-1', name: 'Drums VCA', kind: 'vca' }),
                makeTrack({ id: 't1', name: 'Kick', kind: 'audio', vcaGroupId: 'vca-1' }),
                makeTrack({ id: 'master', name: 'Master', kind: 'master', outputId: 'hw_out' }),
            ],
            sidechainRoutes: [],
        });

        expect(result).toEqual({
            status: 'compiled',
            edgeCount: 2,
            nodeIds: ['master', 't1'],
        });
    });

    it('applies Slice 1 VCA commands and vca-fader automation on WebAudioOfflineBackend without mutating member fader', async () => {
        const { context } = makeMockAudioContext();
        const masterNode = context.createGain();
        const backend = createWebAudioOfflineBackend({
            context: context as unknown as OfflineAudioContext,
            masterNode,
        });

        const result = await backend.apply({
            schemaVersion: 1,
            commands: [
                { kind: 'create-vca-track', vcaId: 'vca-1', name: 'Drums VCA', gain: 0.5, muted: false, soloed: false },
                {
                    kind: 'create-track-strip',
                    trackId: 't1',
                    name: 'Kick',
                    state: { gain: 0.8, pan: 0, muted: false, soloGated: false, vcaMultiplier: 1, vcaId: 'vca-1' },
                    devices: [],
                    honorMuted: true,
                    contributesAudio: true,
                },
                {
                    kind: 'write-parameter',
                    target: { kind: 'vca-fader', vcaId: 'vca-1' },
                    write: { shape: 'step', value: 0.25, time: 1 },
                },
            ],
        });

        expect(result.application).toBe('applied');
        const strip = backend.getTrackStrip('t1')!;
        expect(strip.faderNode.gain.value).toBeCloseTo(0.8, 10);
        expect(strip.vcaGainNode.gain.setValueAtTime).toHaveBeenCalledWith(0.25, 1);

        await backend.apply({
            schemaVersion: 1,
            commands: [{ kind: 'set-vca-mute', vcaId: 'vca-1', muted: true }],
        });
        expect(strip.postFaderGain.gain.value).toBe(0);

        await backend.apply({
            schemaVersion: 1,
            commands: [{ kind: 'set-strip-vca-assignment', trackId: 't1', vcaId: null }],
        });
        expect(strip.vcaGainNode.gain.value).toBe(1);
        expect(strip.postFaderGain.gain.value).toBe(1);
    });

    it('serializes all 8 Slice 1 VCA wire commands and vca-fader target verbatim', () => {
        const commands: AudioGraphCommand[] = [
            { kind: 'create-vca-track', vcaId: 'vca-1', name: 'Drums', gain: 0.5, muted: true, soloed: false },
            { kind: 'set-vca-multiplier', vcaId: 'vca-1', multiplier: 0.75 },
            { kind: 'set-vca-mute', vcaId: 'vca-1', muted: false },
            { kind: 'set-vca-solo', vcaId: 'vca-1', soloed: true },
            { kind: 'set-strip-vca-assignment', trackId: 't1', vcaId: 'vca-1' },
            { kind: 'set-strip-solo', trackId: 't1', soloed: true },
            { kind: 'set-strip-solo-safe', trackId: 't1', soloSafe: true },
            {
                kind: 'write-parameter',
                target: { kind: 'vca-fader', vcaId: 'vca-1' },
                write: { shape: 'step', value: 0.6, time: 0.5 },
            },
            { kind: 'remove-vca-track', vcaId: 'vca-1' },
        ];

        const serialized = commands.map(serializeAudioGraphCommand);
        expect(serialized).toEqual(commands);
    });

    it('orders create-vca-track before strips, avoids double VCA gain, and guards empty soloed VCA on live and offline native graphs', () => {
        const vcaPopulated = makeTrack({ id: 'vca-1', name: 'Drums', kind: 'vca', gain: 0.5, soloed: true });
        const vcaEmpty = makeTrack({ id: 'vca-empty', name: 'Empty', kind: 'vca', gain: 0.4, soloed: true });
        const member = makeTrack({
            id: 't1',
            name: 'Kick',
            kind: 'audio',
            gain: 0.8,
            vcaGroupId: 'vca-1',
            soloSafe: true,
        });
        const projectTracks = [vcaPopulated, vcaEmpty, member];
        const stripTracks = [member];

        const liveCommands = projectLiveGraphTopology({
            stripTracks,
            projectTracks,
            soloGatedTrackIds: new Set(),
            vcaMultiplierByTrackId: new Map([['t1', 0.5]]),
            attachedInstanceIds: new Set(),
            transport: { playing: false, positionSeconds: 0 },
            monitor: 'audible',
            masterGain: 1,
            programme: {
                playbacksByStripId: new Map(),
                bakedStripIds: new Set(),
                webVoicedStripIds: new Set(),
                compensationDelaysByStripId: new Map(),
                exclusions: [],
            },
            inputMonitoredTrackIds: new Set(),
        });

        const createVca1Idx = liveCommands.findIndex((c) => c.kind === 'create-vca-track' && c.vcaId === 'vca-1');
        const createStripIdx = liveCommands.findIndex((c) => c.kind === 'create-track-strip' && c.trackId === 't1');
        expect(createVca1Idx).toBeGreaterThanOrEqual(0);
        expect(createVca1Idx).toBeLessThan(createStripIdx);
        expect(liveCommands).toContainEqual({
            kind: 'create-vca-track',
            vcaId: 'vca-1',
            name: 'Drums',
            gain: 0.5,
            muted: false,
            soloed: true,
        });
        expect(liveCommands).toContainEqual({
            kind: 'create-vca-track',
            vcaId: 'vca-empty',
            name: 'Empty',
            gain: 0.4,
            muted: false,
            soloed: false,
        });
        expect(liveCommands[createStripIdx]).toMatchObject({
            kind: 'create-track-strip',
            trackId: 't1',
            state: {
                gain: 0.8,
                vcaMultiplier: 1,
                vcaId: 'vca-1',
                soloSafe: true,
                soloGateAuthoritative: true,
            },
        });

        const offline = buildNativeOfflineGraphCommands({
            renderableTracks: stripTracks,
            projectTracks,
            contributingTrackIds: new Set(['t1']),
            soloGatedByTrackId: new Map(),
            vcaMultiplierByTrackId: new Map([['t1', 0.5]]),
        });
        expect(offline.stripCommands[0]).toEqual({
            kind: 'create-vca-track',
            vcaId: 'vca-1',
            name: 'Drums',
            gain: 0.5,
            muted: false,
            soloed: true,
        });
        expect(offline.stripCommands[1]).toEqual({
            kind: 'create-vca-track',
            vcaId: 'vca-empty',
            name: 'Empty',
            gain: 0.4,
            muted: false,
            soloed: false,
        });
        expect(offline.stripCommands[2]).toMatchObject({
            kind: 'create-track-strip',
            trackId: 't1',
            state: {
                gain: 0.8,
                vcaMultiplier: 1,
                vcaId: 'vca-1',
                soloSafe: true,
                soloGateAuthoritative: true,
            },
        });
    });

    it('emits mid-roll VCA control diffs with set-strip-vca-assignment before remove-vca-track', () => {
        const diff = changedStripControls({
            before: new Map([
                [
                    't1',
                    {
                        multiplier: 1,
                        gain: 0.8,
                        muted: false,
                        soloGated: false,
                        soloed: false,
                        soloSafe: false,
                        vcaId: 'vca-1',
                    },
                ],
            ]),
            after: new Map([
                [
                    't1',
                    {
                        multiplier: 1,
                        gain: 0.8,
                        muted: false,
                        soloGated: false,
                        soloed: true,
                        soloSafe: true,
                        vcaId: null,
                    },
                ],
            ]),
            beforeVcas: new Map([['vca-1', { name: 'Drums', gain: 0.5, muted: false, soloed: false }]]),
            afterVcas: new Map([['vca-2', { name: 'Bass', gain: 0.7, muted: false, soloed: false }]]),
            inherited: [],
            positionSeconds: 1.5,
        });

        const kinds = diff.controls.map((c) => c.kind);
        expect(kinds.indexOf('create-vca-track')).toBeLessThan(kinds.indexOf('set-strip-vca-assignment'));
        expect(kinds.indexOf('set-strip-vca-assignment')).toBeLessThan(kinds.indexOf('remove-vca-track'));
        expect(diff.controls).toContainEqual({ kind: 'set-strip-solo', trackId: 't1', soloed: true });
        expect(diff.controls).toContainEqual({ kind: 'set-strip-solo-safe', trackId: 't1', soloSafe: true });
    });

    it('emits the raw solo toggle without re-writing an unchanged open downstream bus gate', () => {
        const strip = (soloed: boolean) => ({
            multiplier: 1,
            gain: 1,
            muted: false,
            soloGated: false,
            soloed,
            soloSafe: false,
            vcaId: null,
        });
        const diff = changedStripControls({
            before: new Map([
                ['source', strip(false)],
                ['bus', strip(false)],
            ]),
            after: new Map([
                ['source', strip(true)],
                ['bus', strip(false)],
            ]),
            inherited: [],
            positionSeconds: 0,
        });

        expect(diff.controls).toContainEqual({ kind: 'set-strip-solo', trackId: 'source', soloed: true });
        expect(diff.submitted).toContainEqual({ trackId: 'source', control: 'soloed' });
        expect(
            diff.controls.filter(
                (command) => command.kind === 'write-parameter' && command.target.kind === 'track-solo-gate'
            )
        ).toEqual([]);
    });

    it('projects canonical VCA gain automation onto vca-fader targets with stable target keys', () => {
        const vca = makeTrack({ id: 'vca-1', name: 'Drums VCA', kind: 'vca', gain: 1 });
        const result = projectLiveAutomationWrites({
            stripTracks: [],
            vcaTracks: [vca],
            lanes: [
                {
                    id: 'lane-vca-gain',
                    trackId: 'vca-1',
                    parameterId: 'gain',
                    parameterName: 'Gain',
                    points: [
                        { beat: 0, value: 0.5, curve: 'linear', tension: 0 },
                        { beat: 2, value: 1.0, curve: 'linear', tension: 0 },
                    ],
                    enabled: true,
                    minValue: 0,
                    maxValue: 1,
                },
            ],
            regionStartSeconds: 0,
            regionEndSeconds: 2,
            changes: [],
            projectBeatToSeconds: (beat) => beat * 0.5,
            sampleRate: 48_000,
            compensationDelaySeconds: () => 0.25,
            vcaMultiplierByTrackId: new Map(),
            slewTickSeconds: 0.01,
            resolveLaneCeiling: () => 1,
            carriedDeviceEntries: () => [],
            deviceParameterLaw: {
                acceptsAutomation: () => false,
                clampValue: ({ value }) => value,
                quantiseValue: ({ value }) => value,
            },
        });

        expect(result.entries).toHaveLength(1);
        expect(result.entries[0]!.target).toEqual({ kind: 'vca-fader', vcaId: 'vca-1' });
        expect(liveAutomationTargetKey(result.entries[0]!.target)).toBe(JSON.stringify(['vca-fader', 'vca-1']));
    });

    it('keeps pre-fader sends contributing while cutting post-fader output and sends on a VCA-muted track', () => {
        const vcaMuted = makeTrack({ id: 'vca-1', name: 'Drums', kind: 'vca', muted: true });
        const bus = makeTrack({ id: 'bus-1', name: 'Cue', kind: 'bus' });
        const preFaderTrack = makeTrack({
            id: 't-pre',
            name: 'Pre',
            kind: 'audio',
            vcaGroupId: 'vca-1',
            sends: [{ busId: 'bus-1', level: 0.8, preFader: true }],
        });
        const postFaderTrack = makeTrack({
            id: 't-post',
            name: 'Post',
            kind: 'audio',
            vcaGroupId: 'vca-1',
            sends: [{ busId: 'bus-1', level: 0.8, preFader: false }],
        });
        const projectTracks = [vcaMuted, bus, preFaderTrack, postFaderTrack];

        const reachable = resolvePrintReachability({
            tracks: [bus, preFaderTrack, postFaderTrack],
            honorMuted: () => true,
            sendsRendered: () => true,
            resolveOutputRoute: () => ({ kind: 'prints' }),
            detectorRoutes: [],
            isMuted: (track) => track.muted || Boolean(findActiveVcaTrack(track.vcaGroupId, projectTracks)?.muted),
        });

        expect(reachable.has('bus-1')).toBe(true);
        expect(reachable.has('t-pre')).toBe(true);
        expect(reachable.has('t-post')).toBe(false);
        expect(deriveVcaMultiplier({ vcaGroupId: 'vca-1', tracks: projectTracks })).toBe(1);
    });

    it.each([
        { name: 'a VCA track is soloed', vcaSoloed: true, regularSoloed: false },
        { name: 'a regular track is soloed', vcaSoloed: false, regularSoloed: true },
    ] as const)(
        'marks master strip soloSafe true on live and offline native graphs when $name even if master.soloSafe is false',
        ({ vcaSoloed, regularSoloed }) => {
            const master = makeTrack({
                id: 'master',
                name: 'Master',
                kind: 'master',
                outputId: 'hw_out',
                soloSafe: false,
            });
            const vca = makeTrack({
                id: 'vca-1',
                name: 'Drums',
                kind: 'vca',
                soloed: vcaSoloed,
                soloSafe: false,
            });
            const member = makeTrack({
                id: 'member',
                name: 'Kick',
                kind: 'audio',
                vcaGroupId: 'vca-1',
                soloed: false,
                soloSafe: false,
            });
            const regular = makeTrack({
                id: 'regular',
                name: 'Bass',
                kind: 'audio',
                soloed: regularSoloed,
                soloSafe: false,
            });
            const projectTracks = [master, vca, member, regular];
            const stripTracks = [master, member, regular];

            const liveCommands = projectLiveGraphTopology({
                stripTracks,
                projectTracks,
                soloGatedTrackIds: new Set(),
                vcaMultiplierByTrackId: new Map(),
                attachedInstanceIds: new Set(),
                transport: { playing: false, positionSeconds: 0 },
                monitor: 'audible',
                masterGain: 1,
                programme: {
                    playbacksByStripId: new Map(),
                    bakedStripIds: new Set(),
                    webVoicedStripIds: new Set(),
                    compensationDelaysByStripId: new Map(),
                    exclusions: [],
                },
                inputMonitoredTrackIds: new Set(),
            });

            const offline = buildNativeOfflineGraphCommands({
                renderableTracks: stripTracks,
                projectTracks,
                contributingTrackIds: new Set(['master', 'member', 'regular']),
                soloGatedByTrackId: new Map(),
                vcaMultiplierByTrackId: new Map(),
            });

            for (const commands of [liveCommands, offline.stripCommands]) {
                const stripCommands = commands.filter(
                    (c): c is Extract<AudioGraphCommand, { kind: 'create-track-strip' }> =>
                        c.kind === 'create-track-strip'
                );
                const masterCmd = stripCommands.find((c) => c.trackId === 'master');
                const memberCmd = stripCommands.find((c) => c.trackId === 'member');
                const regularCmd = stripCommands.find((c) => c.trackId === 'regular');

                expect(masterCmd).toMatchObject({
                    kind: 'create-track-strip',
                    trackId: 'master',
                    state: { soloSafe: true },
                });
                expect(memberCmd).toBeDefined();
                expect(memberCmd?.state.soloSafe).not.toBe(true);
                expect(regularCmd).toBeDefined();
                expect(regularCmd?.state.soloSafe).not.toBe(true);
            }
        }
    );
});
