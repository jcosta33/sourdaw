/**
 * What a re-arm of a pass in flight re-reads (#3568, #3575).
 *
 * Both routes that arm an existing pass are here, because the contract belongs
 * to the arm rather than to either caller: an arm claims to re-project the whole
 * world — it clears the pending re-read on that claim — so a caller handing it
 * the arm-time strip objects would be arming against a chain the project has
 * moved past. The in-place re-arm and the locate share one store re-read for
 * exactly that reason, and this file proves both of them take it.
 *
 * Nothing that decides the answer is doubled: the real arm, the real producer,
 * the real stores. A chain re-arm exists precisely because a plugin reached
 * project truth after the pass was taken, so a double for the producer — or for
 * the re-arm itself — would stand exactly where the question is.
 *
 * The order the case is staged in is the order the mirror runs it: the project
 * chain changes first, the engine reports the chain it now holds, and the
 * re-arm follows. A device on project truth that the engine does not report is
 * still Web Audio's, which is a different case and belongs to
 * `isDeviceCarriedByNativeSession`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { Container } from '#/infra/di/Container';
import {
    configureAutomergeStoragePort,
    resetAutomergeStorageProjections,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultSoloModeState, soloModeStore, trackStore, type Device, type Track } from '#/modules/Arrangement/stores';
import {
    getArrangementHandlers,
    setSoloMode,
    setVcaRuntimeProjectionDependencies,
} from '#/modules/Arrangement/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
    redo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    recordActionHistoryEntry,
    markActionHistoryEntryReverted,
    clearActionHistory,
} from '#/modules/CrdtDocument/useCases';

import {
    type AudioGraphAddSendCommand,
    type AudioGraphApplyResult,
    type AudioGraphCommand,
    type AudioGraphCommandBatch,
    type AudioGraphParameterTarget,
    type AudioGraphParameterWrite,
} from '../../../models/AudioGraphBackend';
import { offlineDeviceParameterLawState } from '../../../repositories/offlineScheduler/offlineDeviceParameterLawState';
import {
    offlinePpqEndpointProjectorState,
    type OfflinePpqEndpointProjector,
} from '../../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';
import { readAudioEngine } from '../../engineAccess/readAudioEngine';
import { armNativeLiveAutomationWriter } from '../armNativeLiveAutomationWriter';
import { disarmNativeLiveAutomationWriter } from '../disarmNativeLiveAutomationWriter';
import { nativeLiveAutomationWriter } from '../nativeLiveAutomationWriterState';
import { nativeLiveGraphSession } from '../nativeLiveGraphSessionState';
import { pumpNativeLiveAutomationWriter } from '../pumpNativeLiveAutomationWriter';
import { rearmNativeLiveAutomationWriterInPlace } from '../rearmNativeLiveAutomationWriterInPlace';
import { repositionNativeLiveGraphSession } from '../repositionNativeLiveGraphSession';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

const SAMPLE_RATE = 48_000;
const SECONDS_PER_BEAT = 0.5;
const STRIP_ID = 'track-1';

/** Flat 120 BPM, which is the tempo an unset transport store answers with. */
const projectPpqEndpoints: OfflinePpqEndpointProjector = ({ startPpq, endPpq, sampleRate }) => {
    const startSamples = Math.round(startPpq * SECONDS_PER_BEAT * sampleRate);
    const endSamples = Math.round(endPpq * SECONDS_PER_BEAT * sampleRate);
    return {
        startSamples,
        endSamples,
        durationSamples: endSamples - startSamples,
        startSeconds: startSamples / sampleRate,
        endSeconds: endSamples / sampleRate,
        durationSeconds: (endSamples - startSamples) / sampleRate,
    };
};

function hostedDevice(id: string, instanceId: string): Device {
    return {
        id,
        name: id,
        type: 'external-plugin',
        bypassed: false,
        parameterValues: {},
        externalInstanceId: instanceId,
    };
}

const FIRST_PLUGIN = hostedDevice('plugin-1', 'instance-1');
/** The plugin the engineer drops into the chain mid-take. */
const SECOND_PLUGIN = hostedDevice('plugin-2', 'instance-2');

function trackHolding(devices: readonly Device[]): Track {
    return {
        id: STRIP_ID,
        name: 'Lead',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#ff0000',
        clips: [],
        devices: [...devices],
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
    };
}

type StoredAutomationLane = NonNullable<typeof automationStore.value>['lanes'][number];

/** A lane on the plugin's own parameter 7, which is how a hosted id is spelled. */
function hostedLane(deviceId: string): StoredAutomationLane {
    return {
        id: `lane-${deviceId}`,
        trackId: STRIP_ID,
        parameterId: `${deviceId}:7`,
        parameterName: `${deviceId}:7`,
        enabled: true,
        visible: true,
        collapsed: false,
        objects: [],
        minValue: 0,
        maxValue: 1,
        points: [
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 2, value: 0.8, curve: 'step', tension: 0 },
        ],
    };
}

/** Which devices the pass in flight is currently stamping, in target order. */
function passDeviceIds(): readonly string[] {
    return (nativeLiveAutomationWriter.pass?.targets ?? []).flatMap((slot) =>
        slot.target.kind === 'device-parameter' ? [slot.target.deviceId] : []
    );
}

function publishProjectChain(devices: readonly Device[]): void {
    trackStore.set({ tracks: [trackHolding(devices)], selectedTrackId: null, ghostClips: [] });
}

function publishEngineChain(deviceIds: readonly string[]): void {
    nativeLiveGraphSession.nativeChainByStripId = new Map([[STRIP_ID, [...deviceIds]]]);
}

/**
 * Replace the root document the way a project authority switch does: drop
 * every store's projection of the outgoing document, with the writes it
 * buffered. Otherwise a store keeps an earlier case's value as the base of its
 * next write, and a write equal to that stale base carries no delta for the
 * fresh document to receive.
 */
function installFreshRootDocument(): void {
    configureAutomergeStoragePort(null);
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    resetAutomergeStorageProjections('root');
}

beforeEach(() => {
    setVcaRuntimeProjectionDependencies({ reconcileVcaRuntimeGain: vi.fn() });
    offlinePpqEndpointProjectorState.project = projectPpqEndpoints;
    offlineDeviceParameterLawState.acceptsExternalPluginParameter = (_instanceId, parameterId) => parameterId === '7';
    offlineDeviceParameterLawState.clampExternalPluginValue = ({ value }) => value;
    offlineDeviceParameterLawState.quantiseValue = ({ value }) => value;
    automationStore.set({ lanes: [hostedLane(FIRST_PLUGIN.id), hostedLane(SECOND_PLUGIN.id)] });
    // No backend, so the arm's own pump returns before it sends anything: what
    // this file is about is the projection the pass holds, not the batch.
    nativeLiveGraphSession.backend = null;
    nativeLiveGraphSession.loopRegion = null;
    nativeLiveGraphSession.loopEnabled = false;
    nativeLiveGraphSession.carriedStripIds = new Set([STRIP_ID]);
    publishProjectChain([FIRST_PLUGIN]);
    publishEngineChain([FIRST_PLUGIN.id]);
});

afterEach(() => {
    disarmNativeLiveAutomationWriter();
    nativeLiveGraphSession.backend = null;
    nativeLiveGraphSession.rolling = false;
    soloModeStore.set(defaultSoloModeState);
    offlinePpqEndpointProjectorState.project = null;
    offlineDeviceParameterLawState.acceptsExternalPluginParameter = null;
    offlineDeviceParameterLawState.clampExternalPluginValue = null;
    offlineDeviceParameterLawState.quantiseValue = null;
    automationStore.set({ lanes: [] });
    trackStore.set(null);
    nativeLiveAutomationWriter.pass = null;
    nativeLiveAutomationWriter.pendingRearm = null;
    nativeLiveGraphSession.carriedStripIds = new Set();
    nativeLiveGraphSession.nativeChainByStripId = new Map();
});

describe('live store edits on the existing writer pass', () => {
    const applied: AudioGraphApplyResult = {
        acceptance: 'accepted',
        application: 'applied',
        runtimeRevision: 1,
        admittedBatch: 11,
        reports: [],
    };
    const pump = () =>
        pumpNativeLiveAutomationWriter({
            positionSeconds: 0.02,
            loopWraps: 0,
            batchesApplied: 0,
            writerEpoch: nativeLiveAutomationWriter.epoch,
        });

    function deviceAWrites(commands: readonly AudioGraphCommand[]): readonly AudioGraphParameterWrite[] {
        return commands.flatMap((command) => {
            if (command.kind === 'write-device-parameter' && command.target.parameterId === '4') {
                return [command.write];
            }
            return [];
        });
    }

    // For this authored .1 -> .6 jump, the independent one-pole solution is
    // .6 - .5 * .6^n. The existing 5e-5 delivery gate emits ticks 1..17 and 19;
    // tick 18 and the final residual fit inside the last delivered value's bound.
    // At origin .02, the compiled step is .05 - .02 = .030000000000000002,
    // past the .03 slew tick, so movement starts at absolute frame 2880.
    // At origin 0, the .05 tick reaches the step at frame 2400.
    function editedTrajectory(
        seedFrame: number,
        firstMovingFrame: number
    ): readonly { frame: number; value: number }[] {
        const deliveredTicks = [...Array.from({ length: 17 }, (_, index) => index + 1), 19];
        return [
            { frame: seedFrame, value: 0.1 },
            ...deliveredTicks.map((tick) => ({
                frame: firstMovingFrame + (tick - 1) * 480,
                value: 0.6 - 0.5 * 0.6 ** tick,
            })),
        ];
    }

    function expectTrajectory(
        writes: readonly AudioGraphParameterWrite[],
        expected: readonly { frame: number; value: number }[]
    ): void {
        expect(writes).toHaveLength(expected.length);
        for (const [index, write] of writes.entries()) {
            expect(write.shape).toBe('step');
            if (write.shape !== 'step') {
                throw new Error('the hosted lane must emit device Steps');
            }
            expect(Math.round(write.time * SAMPLE_RATE)).toBe(expected[index]!.frame);
            expect(write.value).toBeCloseTo(expected[index]!.value, 12);
        }
    }

    async function playingWith(
        lanes: readonly StoredAutomationLane[],
        respond: (batch: AudioGraphCommandBatch) => Promise<AudioGraphApplyResult> = async () => applied,
        strips: readonly Track[] = [trackHolding([FIRST_PLUGIN])],
        positionSeconds = 0,
        installedSends: readonly AudioGraphAddSendCommand[] = []
    ): Promise<AudioGraphCommandBatch[]> {
        const liveStrips = strips.filter((track) => track.kind !== 'vca');
        automationStore.set({ lanes: [...lanes] });
        trackStore.set({ tracks: [...strips], selectedTrackId: null, ghostClips: [] });
        nativeLiveGraphSession.carriedStripIds = new Set(liveStrips.map((track) => track.id));
        const batches: AudioGraphCommandBatch[] = [];
        nativeLiveGraphSession.pending = Promise.resolve();
        nativeLiveGraphSession.rolling = true;
        nativeLiveGraphSession.backend = {
            backendId: 'real-store-writer',
            apply: async (batch) => {
                batches.push(batch);
                return respond(batch);
            },
            dispose: () => undefined,
        };
        armNativeLiveAutomationWriter({
            stripTracks: liveStrips,
            installedSends,
            sampleRate: SAMPLE_RATE,
            programmeEndSeconds: 8,
            positionSeconds,
            provenAfterBatch: null,
        });
        await vi.waitFor(() => expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull());
        return batches;
    }

    it.each(['lane', 'vca', 'solo'] as const)(
        'sends a busy %s edit from the same pass after its predecessor settles',
        async (route) => {
            const lane = hostedLane(FIRST_PLUGIN.id);
            const bystander: StoredAutomationLane = {
                ...hostedLane(FIRST_PLUGIN.id),
                id: 'unrelated-pan',
                trackId: 'other',
                parameterId: 'pan',
                points: [
                    { beat: 0, value: 10, curve: 'step', tension: 0 },
                    { beat: 0.16, value: 20, curve: 'step', tension: 0 },
                ],
            };
            const first = { ...trackHolding([FIRST_PLUGIN]), gain: 1.5, vcaGroupId: 'group' };
            const other = { ...trackHolding([]), id: 'other', soloSafe: true };
            const soloSource = { ...trackHolding([]), id: 'solo-source', soloSafe: true };
            const vcaTrack = { ...trackHolding([]), id: 'group', name: 'Group', kind: 'vca' as const, gain: 1 };
            let holdNext = false;
            let settle!: (result: AudioGraphApplyResult) => void;
            let observed!: () => void;
            const sent = new Promise<void>((resolve) => {
                observed = resolve;
            });
            const batches = await playingWith(
                [lane, bystander],
                async () => {
                    if (holdNext) {
                        holdNext = false;
                        observed();
                        return new Promise((resolve) => {
                            settle = resolve;
                        });
                    }
                    return applied;
                },
                [first, other, soloSource, vcaTrack]
            );
            const pass = nativeLiveAutomationWriter.pass!;
            const epoch = nativeLiveAutomationWriter.epoch;
            const unrelated = pass.targets.find(
                (slot) => slot.target.kind !== 'vca-fader' && slot.target.trackId === other.id
            )!;
            const cursor = unrelated.cursor;
            const futureStamps = unrelated.queued.filter((stamp) => stamp.startFrame > 0.03 * SAMPLE_RATE);
            expect(futureStamps.length).toBeGreaterThan(0);
            const change = (stage: 'first' | 'busy') => {
                if (route === 'lane') {
                    const value = stage === 'first' ? 0.4 : 0.7;
                    automationStore.set({
                        lanes: [
                            {
                                ...lane,
                                points: lane.points.map((point, index) => (index === 0 ? { ...point, value } : point)),
                            },
                            bystander,
                        ],
                    });
                } else if (route === 'vca') {
                    const gain = stage === 'first' ? 0.5 : 0.8;
                    trackStore.set({
                        tracks: [first, other, soloSource, { ...vcaTrack, gain }],
                        selectedTrackId: null,
                        ghostClips: [],
                    });
                } else {
                    trackStore.set({
                        tracks: [first, other, { ...soloSource, soloed: stage === 'first' }, vcaTrack],
                        selectedTrackId: null,
                        ghostClips: [],
                    });
                }
            };
            change('first');
            holdNext = true;
            const before = batches.length;
            const predecessor = pump();
            await sent;
            expect(batches).toHaveLength(before + 1);
            const acceptedBeforeBusy = pass.inputs.acceptedRevision;
            change('busy');
            await pumpNativeLiveAutomationWriter({
                positionSeconds: 0.03,
                loopWraps: 0,
                batchesApplied: 0,
                writerEpoch: epoch,
            });
            expect(batches).toHaveLength(before + 1);
            expect(pass.inputs.acceptedRevision).toBe(acceptedBeforeBusy);
            settle(applied);
            await predecessor;
            await nativeLiveGraphSession.pending;
            expect(batches).toHaveLength(before + 2);
            const commands = batches.at(-1)!.commands;
            if (route === 'lane') {
                expect(commands).toContainEqual({
                    kind: 'write-device-parameter',
                    target: {
                        kind: 'device-parameter',
                        trackId: STRIP_ID,
                        deviceId: FIRST_PLUGIN.id,
                        parameterId: '7',
                    },
                    write: { shape: 'hold', time: 0.03 },
                });
                expect(commands).toContainEqual({
                    kind: 'write-device-parameter',
                    target: {
                        kind: 'device-parameter',
                        trackId: STRIP_ID,
                        deviceId: FIRST_PLUGIN.id,
                        parameterId: '7',
                    },
                    write: { shape: 'step', time: 0.03, value: 0.7 },
                });
            } else if (route === 'vca') {
                expect(commands[0]).toEqual({
                    kind: 'set-vca-multiplier',
                    vcaId: 'group',
                    multiplier: 0.8,
                });
                expect(commands).toContainEqual({
                    kind: 'write-parameter',
                    target: { kind: 'vca-fader', vcaId: 'group' },
                    write: { shape: 'step', time: 0.03, value: 0.8 },
                });
            } else {
                expect(commands).toContainEqual({
                    kind: 'write-parameter',
                    target: { kind: 'track-solo-gate', trackId: STRIP_ID },
                    write: { shape: 'step', time: 0.03, value: 1 },
                });
            }
            expect(nativeLiveAutomationWriter.pass).toBe(pass);
            expect(pass.inputs.acceptedRevision).toBe(pass.inputs.revision);
            expect(pass.targets).toContain(unrelated);
            expect(unrelated.cursor).toBe(cursor);
            for (const stamp of futureStamps) {
                expect(unrelated.queued).toContain(stamp);
            }
        }
    );

    it.each(['applied', 'not-applied', 'thrown'] as const)(
        'coalesces the latest busy request after an %s predecessor',
        async (outcome) => {
            const lane = hostedLane(FIRST_PLUGIN.id);
            let holdNext = false;
            let settle!: (result: AudioGraphApplyResult) => void;
            let reject!: (error: Error) => void;
            let observed!: () => void;
            const sent = new Promise<void>((resolve) => {
                observed = resolve;
            });
            let activeApplies = 0;
            let maxActiveApplies = 0;
            const batches = await playingWith([lane], async () => {
                activeApplies += 1;
                maxActiveApplies = Math.max(maxActiveApplies, activeApplies);
                if (holdNext) {
                    holdNext = false;
                    observed();
                    return new Promise((resolve, _reject) => {
                        settle = (result) => {
                            activeApplies -= 1;
                            resolve(result);
                        };
                        reject = (error) => {
                            activeApplies -= 1;
                            _reject(error);
                        };
                    });
                }
                activeApplies -= 1;
                return applied;
            });
            const pass = nativeLiveAutomationWriter.pass!;
            const epoch = nativeLiveAutomationWriter.epoch;
            pass.provenAfterBatch = 11;
            const change = (value: number) => {
                automationStore.set({
                    lanes: [
                        {
                            ...lane,
                            points: lane.points.map((point, index) => (index === 0 ? { ...point, value } : point)),
                        },
                    ],
                });
            };
            change(0.4);
            holdNext = true;
            const before = batches.length;
            const predecessor = pumpNativeLiveAutomationWriter({
                positionSeconds: 0.02,
                loopWraps: 0,
                batchesApplied: 11,
                writerEpoch: epoch,
            });
            await sent;
            change(0.6);
            await pumpNativeLiveAutomationWriter({
                positionSeconds: 0.025,
                loopWraps: 1,
                batchesApplied: 11,
                writerEpoch: epoch,
            });
            change(0.7);
            await pumpNativeLiveAutomationWriter({
                positionSeconds: 0.03,
                loopWraps: 2,
                batchesApplied: 11,
                writerEpoch: epoch,
            });
            await pumpNativeLiveAutomationWriter({
                positionSeconds: 0.04,
                loopWraps: 3,
                batchesApplied: 10,
                writerEpoch: epoch,
            });
            expect(batches).toHaveLength(before + 1);
            expect(maxActiveApplies).toBe(1);
            expect(pass.pendingBusy?.input.positionSeconds).toBe(0.03);
            expect(pass.pendingBusy?.input.loopWraps).toBe(2);
            expect(pass.pendingBusy?.input.batchesApplied).toBe(11);
            if (outcome === 'thrown') {
                reject(new Error('held backend fault'));
            } else if (outcome === 'not-applied') {
                settle({ acceptance: 'rejected', application: 'not-applied', reason: 'test refusal' });
            } else {
                settle(applied);
            }
            await predecessor;
            await nativeLiveGraphSession.pending;
            expect(batches).toHaveLength(before + 2);
            expect(maxActiveApplies).toBe(1);
            expect(pass.pendingBusy).toBeNull();
            expect(pass.lastLoopWraps).toBe(2);
            expect(batches.at(-1)!.commands).toContainEqual({
                kind: 'write-device-parameter',
                target: {
                    kind: 'device-parameter',
                    trackId: STRIP_ID,
                    deviceId: FIRST_PLUGIN.id,
                    parameterId: '7',
                },
                write: { shape: 'hold', time: 0.03 },
            });
            expect(batches.at(-1)!.commands).toContainEqual({
                kind: 'write-device-parameter',
                target: {
                    kind: 'device-parameter',
                    trackId: STRIP_ID,
                    deviceId: FIRST_PLUGIN.id,
                    parameterId: '7',
                },
                write: { shape: 'step', time: 0.03, value: 0.7 },
            });
            expect(pass.inputs.acceptedRevision).toBe(pass.inputs.revision);
        }
    );

    it.each(['disarm', 'replace-backend'] as const)(
        'discards a busy request after %s changes its authority',
        async (transition) => {
            const lane = hostedLane(FIRST_PLUGIN.id);
            let holdNext = false;
            let settle!: (result: AudioGraphApplyResult) => void;
            let observed!: () => void;
            const sent = new Promise<void>((resolve) => {
                observed = resolve;
            });
            const batches = await playingWith([lane], async () => {
                if (holdNext) {
                    holdNext = false;
                    observed();
                    return new Promise((resolve) => {
                        settle = resolve;
                    });
                }
                return applied;
            });
            const pass = nativeLiveAutomationWriter.pass!;
            const epoch = nativeLiveAutomationWriter.epoch;
            automationStore.set({
                lanes: [{ ...lane, points: lane.points.map((point) => ({ ...point, value: 0.4 })) }],
            });
            holdNext = true;
            const before = batches.length;
            const predecessor = pump();
            await sent;
            automationStore.set({ lanes: [] });
            await pumpNativeLiveAutomationWriter({
                positionSeconds: 0.03,
                loopWraps: 0,
                batchesApplied: 0,
                writerEpoch: epoch,
            });
            expect(pass.pendingBusy).not.toBeNull();
            if (transition === 'disarm') {
                disarmNativeLiveAutomationWriter();
            } else {
                nativeLiveGraphSession.backend = { ...nativeLiveGraphSession.backend!, backendId: 'replacement' };
            }
            settle(applied);
            await predecessor;
            await nativeLiveGraphSession.pending;
            expect(batches).toHaveLength(before + 1);
            expect(pass.pendingBusy).toBeNull();
            expect(nativeLiveAutomationWriter.pass).toBe(transition === 'disarm' ? null : pass);
            expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull();
            expect(pass.inputs.acceptedRevision).not.toBe(pass.inputs.revision);
        }
    );

    it('cancels only edited/removed A and preserves B on the same effect and the unrelated strip cursor/stamps', async () => {
        offlineDeviceParameterLawState.acceptsExternalPluginParameter = (_instance, id) => id === '7' || id === '4';
        const a = {
            ...hostedLane(FIRST_PLUGIN.id),
            id: 'A',
            parameterId: `${FIRST_PLUGIN.id}:4`,
            points: [
                { beat: 0, value: 0.1, curve: 'step' as const, tension: 0 },
                { beat: 0.1, value: 0.9, curve: 'step' as const, tension: 0 },
            ],
        };
        const b = { ...hostedLane(FIRST_PLUGIN.id), id: 'B' };
        const other = { ...trackHolding([]), id: 'unrelated', name: 'Unrelated' };
        const pan = {
            ...b,
            id: 'pan',
            trackId: other.id,
            parameterId: 'pan',
            points: [{ beat: 0, value: 10, curve: 'step' as const, tension: 0 }],
        };
        const batches = await playingWith([a, b, pan], async () => applied, [trackHolding([FIRST_PLUGIN]), other]);
        const pass = nativeLiveAutomationWriter.pass!;
        const bystander = pass.targets.find(
            (slot) => slot.target.kind === 'device-parameter' && slot.target.parameterId === '7'
        )!;
        const cursor = bystander.cursor;
        const stamps = [...bystander.queued];
        const otherSlot = pass.targets.find(
            (slot) => slot.target.kind === 'track-pan' && slot.target.trackId === other.id
        )!;
        const otherCursor = otherSlot.cursor;
        const otherStamps = [...otherSlot.queued];
        automationStore.set({
            lanes: [
                { ...a, points: a.points.map((point, index) => (index === 1 ? { ...point, value: 0.6 } : point)) },
                b,
                pan,
            ],
        });
        await pump();
        const commands = batches.at(-1)!.commands;
        expect(commands[0]).toMatchObject({
            kind: 'write-device-parameter',
            target: { parameterId: '4' },
            write: { shape: 'hold', time: 0.02 },
        });
        const edited = pass.targets.find(
            (slot) => slot.target.kind === 'device-parameter' && slot.target.parameterId === '4'
        )!;
        const expected = editedTrajectory(960, 2880);
        expectTrajectory(edited.writes, expected);
        expectTrajectory(
            deviceAWrites(commands).filter((write) => write.shape === 'step'),
            expected.filter((step) => step.frame < 0.12 * SAMPLE_RATE)
        );
        const firstChanged = deviceAWrites(commands)[2]!;
        expect(firstChanged).toMatchObject({ shape: 'step', value: expect.closeTo(0.3, 12) });
        // The old .9-target curve would deliver .42 at this same first moving tick.
        expect(firstChanged).not.toMatchObject({ value: expect.closeTo(0.42, 12) });
        expect(pass.targets).toContain(bystander);
        expect(bystander.cursor).toBe(cursor);
        for (const [index, stamp] of stamps.entries()) {
            expect(bystander.queued[index]).toBe(stamp);
        }
        expect(pass.targets).toContain(otherSlot);
        expect(otherSlot.cursor).toBe(otherCursor);
        for (const [index, stamp] of otherStamps.entries()) {
            expect(otherSlot.queued[index]).toBe(stamp);
        }
        automationStore.set({ lanes: [b, pan] });
        await pump();
        expect(batches.at(-1)!.commands).toEqual([
            {
                kind: 'write-device-parameter',
                target: { kind: 'device-parameter', trackId: STRIP_ID, deviceId: FIRST_PLUGIN.id, parameterId: '4' },
                write: { shape: 'hold', time: 0.02 },
            },
        ]);
        const count = batches.length;
        automationStore.set({ lanes: [structuredClone(b), pan] });
        await pump();
        expect(batches).toHaveLength(count);
    });

    it('retains newer dirty work across a pending accepted or refused batch and fences disarmed observers', async () => {
        const lane = hostedLane(FIRST_PLUGIN.id);
        const batches: AudioGraphCommandBatch[] = [];
        let mode: 'initial' | 'pending' | 'refused' | 'accepted' = 'initial';
        let settle!: (result: AudioGraphApplyResult) => void;
        let observed!: () => void;
        const sent = new Promise<void>((resolve) => {
            observed = resolve;
        });
        await playingWith([lane], async (batch) => {
            batches.push(batch);
            if (mode === 'pending') {
                observed();
                return new Promise((resolve) => {
                    settle = resolve;
                });
            }
            if (mode === 'refused') {
                return { acceptance: 'rejected', application: 'not-applied', reason: 'test refusal' };
            }
            return applied;
        });
        mode = 'pending';
        automationStore.set({ lanes: [{ ...lane, points: lane.points.map((point) => ({ ...point, value: 0.3 })) }] });
        const pending = pump();
        await sent;
        automationStore.set({ lanes: [] });
        settle(applied);
        await pending;
        mode = 'refused';
        await pump();
        expect(batches.at(-1)!.commands[0]).toMatchObject({ write: { shape: 'hold' } });
        mode = 'accepted';
        await pump();
        expect(batches.at(-1)!.commands[0]).toMatchObject({ write: { shape: 'hold' } });
        disarmNativeLiveAutomationWriter();
        automationStore.set({ lanes: [lane] });
        const count = batches.length;
        await pump();
        expect(batches).toHaveLength(count);
    });

    it.each(
        (['device', 'loop-device', 'strip', 'new-device'] as const).flatMap((route) =>
            (route === 'new-device' ? (['remove'] as const) : (['revert', 'remove'] as const)).flatMap((change) =>
                (['applied', 'not-applied'] as const).map((application) => ({ route, change, application }))
            )
        )
    )(
        'cancels a pending $route edit across $change and re-arm after $application',
        async ({ route, change, application }) => {
            offlineDeviceParameterLawState.acceptsExternalPluginParameter = (_instance, id) => id === '7' || id === '4';
            if (route === 'loop-device') {
                nativeLiveGraphSession.loopRegion = { enabled: true, startSeconds: 0, endSeconds: 1 };
                nativeLiveGraphSession.loopEnabled = true;
            }
            const lane: StoredAutomationLane = {
                ...hostedLane(FIRST_PLUGIN.id),
                id: 'edited',
                parameterId: route === 'strip' ? 'pan' : `${FIRST_PLUGIN.id}:4`,
            };
            const bystander: StoredAutomationLane = {
                ...hostedLane(FIRST_PLUGIN.id),
                points: [
                    { beat: 0, value: 0.1, curve: 'step', tension: 0 },
                    { beat: 0.1, value: 0.9, curve: 'step', tension: 0 },
                ],
            };
            const other = { ...trackHolding([]), id: 'unrelated', name: 'Unrelated' };
            const pan: StoredAutomationLane = {
                ...bystander,
                id: 'unrelated-pan',
                trackId: other.id,
                parameterId: 'pan',
                points: [
                    { beat: 0, value: 10, curve: 'step', tension: 0 },
                    { beat: 0.1, value: 20, curve: 'step', tension: 0 },
                ],
            };
            let pending = false;
            let settle!: (result: AudioGraphApplyResult) => void;
            let observed!: () => void;
            const sent = new Promise<void>((resolve) => {
                observed = resolve;
            });
            const initialLanes = [bystander, pan];
            if (route !== 'new-device') {
                initialLanes.unshift(lane);
            }
            const batches = await playingWith(initialLanes, async () => {
                if (!pending) {
                    return applied;
                }
                observed();
                return new Promise((resolve) => {
                    settle = resolve;
                });
            }, [trackHolding([FIRST_PLUGIN]), other]);
            let target: AudioGraphParameterTarget = {
                kind: 'device-parameter',
                trackId: STRIP_ID,
                deviceId: FIRST_PLUGIN.id,
                parameterId: '4',
            };
            if (route === 'strip') {
                target = { kind: 'track-pan', trackId: STRIP_ID };
            }
            const targetWrites = (commands: readonly AudioGraphCommand[]) =>
                commands.flatMap((command) => {
                    if (
                        (command.kind === 'write-device-parameter' || command.kind === 'write-parameter') &&
                        JSON.stringify(command.target) === JSON.stringify(target)
                    ) {
                        return [command.write];
                    }
                    return [];
                });
            const outgoing = nativeLiveAutomationWriter.pass!;
            const unaffected = outgoing.targets.filter(
                (slot) => JSON.stringify(slot.target) !== JSON.stringify(target)
            );
            const preserved = unaffected.flatMap((slot) => slot.queued.filter((stamp) => stamp.startFrame >= 2880));
            expect(preserved.length).toBeGreaterThan(0);
            pending = true;
            automationStore.set({
                lanes: [
                    {
                        ...lane,
                        points: [
                            lane.points[0]!,
                            { beat: 0.1, value: 0.3, curve: 'step', tension: 0 },
                            lane.points[1]!,
                        ],
                    },
                    bystander,
                    pan,
                ],
            });
            const flight = pump();
            await sent;
            if (route !== 'strip') {
                // The real 10 ms / alpha .4 producer delivers .24 at .06, not a raw .3 at .05.
                expect(targetWrites(batches.at(-1)!.commands)).toContainEqual({
                    shape: 'step',
                    time: 0.06,
                    value: 0.24,
                });
            }
            const currentLanes = [bystander, pan];
            if (change === 'revert') {
                currentLanes.unshift(lane);
            }
            automationStore.set({ lanes: currentLanes });
            // A feed tick may observe the reverted truth while the edited apply is still unanswered.
            await pump();
            rearmNativeLiveAutomationWriterInPlace({ positionSeconds: 0.02, provenAfterBatch: 11 });
            const successor = nativeLiveAutomationWriter.pass!;
            const successorEpoch = nativeLiveAutomationWriter.epoch;
            const acceptedRevision = outgoing.inputs.acceptedRevision;
            pending = false;
            let result: AudioGraphApplyResult = applied;
            if (application === 'not-applied') {
                result = { acceptance: 'rejected', application: 'not-applied', reason: 'test refusal' };
            }
            settle(result);
            await flight;
            await vi.waitFor(() => expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull());
            expect(nativeLiveAutomationWriter.pass).toBe(successor);
            expect(nativeLiveAutomationWriter.epoch).toBe(successorEpoch);
            expect(outgoing.inputs.acceptedRevision).toBe(acceptedRevision);
            const successorCommands = batches.at(-1)!.commands;
            const corrected = targetWrites(successorCommands);
            expect(corrected[0]).toEqual({ shape: 'hold', time: 0.02 });
            if (route !== 'strip') {
                const expected: AudioGraphParameterWrite[] = [{ shape: 'hold', time: 0.02 }];
                if (change === 'revert') {
                    expected.push({ shape: 'step', time: 0.02, value: 0.2 });
                }
                expect(corrected).toEqual(expected);
            }
            expect(
                successorCommands.filter(
                    (command) =>
                        (command.kind === 'write-device-parameter' || command.kind === 'write-parameter') &&
                        command.write.shape === 'hold'
                )
            ).toHaveLength(1);
            for (const stamp of preserved) {
                expect(successor.targets.flatMap((slot) => slot.queued)).toContain(stamp);
                expect(stamp.admittedBatch).toBe(11);
            }
            if (route === 'loop-device') {
                await pumpNativeLiveAutomationWriter({
                    positionSeconds: 0.01,
                    loopWraps: 1,
                    batchesApplied: 11,
                    writerEpoch: successorEpoch,
                });
                expect(targetWrites(batches.at(-1)!.commands)).toEqual(
                    change === 'revert' ? [{ shape: 'step', time: 0, value: 0.2 }] : []
                );
            }
        }
    );

    it('follows linked clip-scoped content and enabled/off transitions through the actual producer', async () => {
        const source = { ...hostedLane(FIRST_PLUGIN.id), id: 'source', trackId: 'source-only' };
        const linked = {
            ...hostedLane(FIRST_PLUGIN.id),
            id: 'linked',
            linkedLaneId: source.id,
            clipId: 'clip',
            points: [],
        };
        const track = trackHolding([FIRST_PLUGIN]);
        track.clips = [
            {
                id: 'clip',
                trackId: STRIP_ID,
                name: 'Clip',
                type: 'audio',
                startBeat: 0,
                endBeat: 4,
                fadeInBeats: 0,
                fadeOutBeats: 0,
                gain: 1,
                color: '#ff0000',
                locked: false,
                muted: false,
            },
        ];
        const batches = await playingWith([source, linked], async () => applied, [track]);
        automationStore.set({
            lanes: [{ ...source, points: source.points.map((point) => ({ ...point, value: 0.45 })) }, linked],
        });
        await pump();
        expect(batches.at(-1)!.commands[0]).toMatchObject({
            kind: 'write-device-parameter',
            target: { parameterId: '7' },
            write: { shape: 'hold' },
        });
        expect(
            batches
                .at(-1)!
                .commands.some(
                    (command) =>
                        command.kind === 'write-device-parameter' &&
                        command.write.shape === 'step' &&
                        command.write.value === 0.45
                )
        ).toBe(true);
        automationStore.set({ lanes: [source, { ...linked, enabled: false }] });
        await pump();
        expect(batches.at(-1)!.commands).toHaveLength(1);
        expect(batches.at(-1)!.commands[0]).toMatchObject({ write: { shape: 'hold' } });
        automationStore.set({ lanes: [source, linked] });
        await pump();
        trackStore.set({ tracks: [{ ...track, automationMode: 'off' }], selectedTrackId: null, ghostClips: [] });
        await pump();
        expect(batches.at(-1)!.commands).toHaveLength(1);
        expect(batches.at(-1)!.commands[0]).toMatchObject({ write: { shape: 'hold' } });
    });

    it('re-reads a same-id track/device replacement through its actual current instance law', async () => {
        offlineDeviceParameterLawState.clampExternalPluginValue = ({ externalInstanceId, value }) =>
            externalInstanceId === 'replacement' ? value / 2 : value;
        const lane = hostedLane(FIRST_PLUGIN.id);
        const original = trackHolding([FIRST_PLUGIN]);
        const batches = await playingWith([lane], async () => applied, [original]);
        const count = batches.length;
        trackStore.set({ tracks: [{ ...original, name: 'Renamed' }], selectedTrackId: null, ghostClips: [] });
        await pump();
        expect(batches).toHaveLength(count);
        trackStore.set({
            tracks: [{ ...original, devices: [{ ...FIRST_PLUGIN, externalInstanceId: 'replacement' }] }],
            selectedTrackId: null,
            ghostClips: [],
        });
        await pump();
        expect(batches.at(-1)!.commands[0]).toEqual({
            kind: 'write-device-parameter',
            target: { kind: 'device-parameter', trackId: STRIP_ID, deviceId: FIRST_PLUGIN.id, parameterId: '7' },
            write: { shape: 'hold', time: 0.02 },
        });
        expect(batches.at(-1)!.commands[1]).toMatchObject({ write: { shape: 'step', value: 0.1, time: 0.02 } });
    });

    it('uses the edited loop curve at the real seam and keeps the bystander loop slot', async () => {
        offlineDeviceParameterLawState.acceptsExternalPluginParameter = (_instance, id) => id === '7' || id === '4';
        nativeLiveGraphSession.loopRegion = { enabled: true, startSeconds: 0, endSeconds: 1 };
        nativeLiveGraphSession.loopEnabled = true;
        const a: StoredAutomationLane = {
            ...hostedLane(FIRST_PLUGIN.id),
            id: 'A',
            parameterId: `${FIRST_PLUGIN.id}:4`,
            points: [
                { beat: 0, value: 0.1, curve: 'step', tension: 0 },
                { beat: 0.1, value: 0.9, curve: 'step', tension: 0 },
            ],
        };
        const b = { ...hostedLane(FIRST_PLUGIN.id), id: 'B' };
        let admittedBatch = 0;
        const batches = await playingWith([a, b], async () => ({ ...applied, admittedBatch: ++admittedBatch }));
        const pass = nativeLiveAutomationWriter.pass!;
        const epoch = nativeLiveAutomationWriter.epoch;
        const loopB = pass.loopTargets!.find(
            (slot) => slot.target.kind === 'device-parameter' && slot.target.parameterId === '7'
        )!;
        automationStore.set({
            lanes: [
                { ...a, points: a.points.map((point, index) => (index === 1 ? { ...point, value: 0.6 } : point)) },
                b,
            ],
        });
        await pump();
        expect(pass.loopTargets).toContain(loopB);
        const seamBatchIndex = batches.length;
        await pumpNativeLiveAutomationWriter({
            positionSeconds: 0.01,
            loopWraps: 1,
            batchesApplied: admittedBatch,
            writerEpoch: epoch,
        });
        const expected = editedTrajectory(0, 2400);
        const seamWrites = deviceAWrites(batches.at(-1)!.commands);
        expectTrajectory(
            seamWrites,
            expected.filter((step) => step.frame < 0.11 * SAMPLE_RATE)
        );
        expect(seamWrites[1]).toMatchObject({ shape: 'step', value: expect.closeTo(0.3, 12) });
        expect(seamWrites[1]).not.toMatchObject({ value: expect.closeTo(0.42, 12) });
        expect(seamWrites.some((write) => write.shape === 'step' && write.value === 0.9)).toBe(false);
        expect(pass.targets).toContain(loopB);
        for (const positionSeconds of [0.11, 0.21, 0.31]) {
            const drainedBatch = admittedBatch;
            await pumpNativeLiveAutomationWriter({
                positionSeconds,
                loopWraps: 1,
                batchesApplied: drainedBatch,
                writerEpoch: epoch,
            });
            expect(nativeLiveAutomationWriter.epoch).toBe(epoch);
        }
        const delivered = batches.slice(seamBatchIndex).flatMap((batch) => deviceAWrites(batch.commands));
        expectTrajectory(delivered, expected);
        const tail = delivered.at(-1)!;
        expect(tail.shape).toBe('step');
        if (tail.shape !== 'step') {
            throw new Error('the delivered hosted tail must be a Step');
        }
        expect(tail.time).toBeGreaterThan(0.2);
        expect(tail.value).toBeLessThan(0.6);
        expect(0.6 - tail.value).toBeLessThanOrEqual(5e-5);
        expect(Math.abs(tail.value - 0.9)).toBeGreaterThan(0.29);
    });

    it('delivers an exact edited held value and its real loop wrap on the same epoch and admitted fences', async () => {
        offlineDeviceParameterLawState.acceptsExternalPluginParameter = (_instance, id) => id === '7' || id === '4';
        nativeLiveGraphSession.loopRegion = { enabled: true, startSeconds: 0.35, endSeconds: 1 };
        nativeLiveGraphSession.loopEnabled = true;
        const a: StoredAutomationLane = {
            ...hostedLane(FIRST_PLUGIN.id),
            id: 'A',
            parameterId: `${FIRST_PLUGIN.id}:4`,
            points: [
                { beat: 0, value: 0.1, curve: 'step', tension: 0 },
                { beat: 0.1, value: 0.9, curve: 'step', tension: 0 },
            ],
        };
        const b = { ...hostedLane(FIRST_PLUGIN.id), id: 'B' };
        let admittedBatch = 0;
        const batches = await playingWith(
            [a, b],
            async () => ({ ...applied, admittedBatch: ++admittedBatch }),
            [trackHolding([FIRST_PLUGIN])],
            0.35
        );
        const pass = nativeLiveAutomationWriter.pass!;
        const epoch = nativeLiveAutomationWriter.epoch;
        const pumpAtWrap = (loopWraps: number) =>
            pumpNativeLiveAutomationWriter({
                positionSeconds: 0.35,
                loopWraps,
                batchesApplied: admittedBatch,
                writerEpoch: epoch,
            });
        await pumpAtWrap(0);
        const bystander = pass.targets.find(
            (slot) => slot.target.kind === 'device-parameter' && slot.target.parameterId === '7'
        )!;
        const loopB = pass.loopTargets!.find(
            (slot) => slot.target.kind === 'device-parameter' && slot.target.parameterId === '7'
        )!;
        const cursor = bystander.cursor;
        const stamps = [...bystander.queued];
        expect(deviceAWrites(batches[0]!.commands)).toEqual([{ shape: 'step', value: 0.9, time: 0.35 }]);
        automationStore.set({
            lanes: [
                { ...a, points: a.points.map((point, index) => (index === 1 ? { ...point, value: 0.6 } : point)) },
                b,
            ],
        });
        await pumpAtWrap(0);
        const target = {
            kind: 'device-parameter',
            trackId: STRIP_ID,
            deviceId: FIRST_PLUGIN.id,
            parameterId: '4',
        };
        expect(batches.at(-1)!.commands).toEqual([
            { kind: 'write-device-parameter', target, write: { shape: 'hold', time: 0.35 } },
            { kind: 'write-device-parameter', target, write: { shape: 'step', value: 0.6, time: 0.35 } },
        ]);
        expect(pass.targets).toContain(bystander);
        expect(pass.loopTargets).toContain(loopB);
        expect(bystander.cursor).toBe(cursor);
        for (const [index, stamp] of stamps.entries()) {
            expect(bystander.queued[index]).toBe(stamp);
        }
        const edited = pass.targets.find(
            (slot) => slot.target.kind === 'device-parameter' && slot.target.parameterId === '4'
        )!;
        expect(edited.queued.map((stamp) => stamp.admittedBatch)).toEqual([admittedBatch]);
        const editFence = admittedBatch;
        await pumpAtWrap(1);
        expect(admittedBatch).toBe(editFence + 1);
        expect(deviceAWrites(batches.at(-1)!.commands)).toEqual([{ shape: 'step', value: 0.6, time: 0.35 }]);
        expect(pass.targets).toContain(loopB);
        expect(nativeLiveAutomationWriter.epoch).toBe(epoch);
        expect(
            pass.targets
                .find((slot) => slot.target.kind === 'device-parameter' && slot.target.parameterId === '4')!
                .queued.some((stamp) => stamp.admittedBatch === admittedBatch)
        ).toBe(true);
    });

    it('does not let a late accepted edit advance a disarmed pass or clear its successor flight', async () => {
        const lane = hostedLane(FIRST_PLUGIN.id);
        let pending = false;
        let settle!: (result: AudioGraphApplyResult) => void;
        let observed!: () => void;
        const sent = new Promise<void>((resolve) => {
            observed = resolve;
        });
        const batches = await playingWith([lane], async () => {
            if (pending) {
                observed();
                return new Promise((resolve) => {
                    settle = resolve;
                });
            }
            return applied;
        });
        const outgoing = nativeLiveAutomationWriter.pass!;
        const acceptedRevision = outgoing.inputs.acceptedRevision;
        const oldSlot = outgoing.targets[0]!;
        const cursor = oldSlot.cursor;
        pending = true;
        automationStore.set({ lanes: [{ ...lane, points: lane.points.map((point) => ({ ...point, value: 0.3 })) }] });
        const flight = pump();
        await sent;
        automationStore.set({ lanes: [{ ...lane, points: lane.points.map((point) => ({ ...point, value: 0.35 })) }] });
        await pumpNativeLiveAutomationWriter({
            positionSeconds: 0.03,
            loopWraps: 0,
            batchesApplied: 0,
            writerEpoch: nativeLiveAutomationWriter.epoch,
        });
        expect(outgoing.pendingBusy).not.toBeNull();
        disarmNativeLiveAutomationWriter();
        const retiredRevision = outgoing.inputs.revision;
        automationStore.set({ lanes: [{ ...lane, points: lane.points.map((point) => ({ ...point, value: 0.4 })) }] });
        expect(outgoing.inputs.revision).toBe(retiredRevision);
        pending = false;
        armNativeLiveAutomationWriter({
            stripTracks: [trackHolding([FIRST_PLUGIN])],
            sampleRate: SAMPLE_RATE,
            programmeEndSeconds: 8,
            positionSeconds: 0.02,
            provenAfterBatch: null,
        });
        const successor = nativeLiveAutomationWriter.pass!;
        expect(successor).not.toBe(outgoing);
        settle(applied);
        await flight;
        await vi.waitFor(() => expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull());
        expect(nativeLiveAutomationWriter.pass).toBe(successor);
        expect(outgoing.pendingBusy).toBeNull();
        expect(outgoing.inputs.acceptedRevision).toBe(acceptedRevision);
        expect(oldSlot.cursor).toBe(cursor);
        expect(
            batches
                .slice(1)
                .flatMap((batch) => batch.commands)
                .some(
                    (command) =>
                        command.kind === 'write-device-parameter' &&
                        command.write.shape === 'step' &&
                        command.write.value === 0.35
                )
        ).toBe(false);
        expect(successor.targets[0]!.writes.some((write) => write.shape === 'step' && write.value === 0.4)).toBe(true);
        expect(successor.targets[0]!.cursor).toBeGreaterThan(0);
    });

    it('carries an unadmitted device edit through the real locate without pretending locate canceled its old stamps', async () => {
        const lane = hostedLane(FIRST_PLUGIN.id);
        const batches = await playingWith([lane]);
        const outgoing = nativeLiveAutomationWriter.pass!;
        const held = outgoing.targets[0]!.queued[0]!;
        automationStore.set({ lanes: [{ ...lane, points: lane.points.map((point) => ({ ...point, value: 0.4 })) }] });
        expect(await repositionNativeLiveGraphSession({ positionSeconds: 0.03 })).toEqual({ outcome: 'repositioned' });
        await vi.waitFor(() => expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull());
        expect(nativeLiveAutomationWriter.pass).not.toBe(outgoing);
        expect(batches.at(-1)!.commands).toEqual([
            {
                kind: 'write-device-parameter',
                target: { kind: 'device-parameter', trackId: STRIP_ID, deviceId: FIRST_PLUGIN.id, parameterId: '7' },
                write: { shape: 'hold', time: 0.03 },
            },
            {
                kind: 'write-device-parameter',
                target: { kind: 'device-parameter', trackId: STRIP_ID, deviceId: FIRST_PLUGIN.id, parameterId: '7' },
                write: { shape: 'step', time: 0.03, value: 0.4 },
            },
        ]);
        expect(nativeLiveAutomationWriter.pass!.targets[0]!.queued).toContain(held);
    });

    it('uses actual solo and mute Steps without a Hold, curve or playhead move', async () => {
        const first = trackHolding([FIRST_PLUGIN]);
        const other = { ...trackHolding([]), id: 'other', name: 'Other' };
        const batches = await playingWith([], async () => applied, [first, other]);
        trackStore.set({ tracks: [first, { ...other, soloed: true }], selectedTrackId: null, ghostClips: [] });
        await pump();
        expect(batches.at(-1)!.commands).toEqual([
            {
                kind: 'write-parameter',
                target: { kind: 'track-solo-gate', trackId: STRIP_ID },
                write: { shape: 'step', time: 0.02, value: 0 },
            },
            {
                kind: 'set-strip-solo',
                trackId: 'other',
                soloed: true,
            },
        ]);
        trackStore.set({ tracks: [{ ...first, muted: true }, other], selectedTrackId: null, ghostClips: [] });
        await pump();
        expect(batches.at(-1)!.commands).toEqual([
            {
                kind: 'write-parameter',
                target: { kind: 'track-solo-gate', trackId: STRIP_ID },
                write: { shape: 'step', time: 0.02, value: 1 },
            },
            {
                kind: 'write-parameter',
                target: { kind: 'track-mute-gate', trackId: STRIP_ID },
                write: { shape: 'step', time: 0.02, value: 0 },
            },
            {
                kind: 'set-strip-solo',
                trackId: 'other',
                soloed: false,
            },
        ]);
        expect(nativeLiveAutomationWriter.pass?.targets).toEqual([]);
    });

    function installedBusSend(level: number) {
        const installed: AudioGraphAddSendCommand = {
            kind: 'add-send',
            trackId: STRIP_ID,
            busId: 'return',
            tap: 'post-fader',
            level,
        };
        const source: Track = {
            ...trackHolding([]),
            kind: 'bus',
            sends: [{ busId: installed.busId, preFader: false, level }],
        };
        const destination: Track = { ...trackHolding([]), kind: 'bus', id: installed.busId };
        return { installed, source, destination };
    }

    it('applies a committed zero, Undo and Redo to the installed bus send during the same roll', async () => {
        const { installed, source, destination } = installedBusSend(0.50118723);
        Container.clear();
        fillAudioEngineToken();
        installFreshRootDocument();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: recordActionHistoryEntry,
            markReverted: markActionHistoryEntryReverted,
            clear: clearActionHistory,
        });
        const webSend = vi.spyOn(readAudioEngine(), 'setSend').mockImplementation(() => undefined);
        try {
            const batches = await playingWith([], async () => applied, [source, destination], 0, [installed]);
            const epoch = nativeLiveAutomationWriter.epoch;
            const setZero = () =>
                executeAppAction({
                    type: 'setSend',
                    payload: {
                        trackId: source.id,
                        busId: destination.id,
                        level: 0,
                        expectedLevel: installed.level,
                        expectedPreFader: false,
                    },
                });
            expect(batches).toEqual([]);
            for (const [frame, level, edit] of [
                [960, 0, setZero],
                [1920, installed.level, undo],
                [2880, 0, redo],
            ] as const) {
                await edit();
                expect(trackStore.value?.tracks.find(({ id }) => id === source.id)?.sends).toEqual([
                    { busId: destination.id, preFader: false, level },
                ]);
                const time = frame / SAMPLE_RATE;
                await pumpNativeLiveAutomationWriter({
                    positionSeconds: time,
                    loopWraps: 0,
                    batchesApplied: applied.admittedBatch ?? 0,
                    writerEpoch: epoch,
                });
                expect(batches.at(-1)?.commands).toEqual([
                    {
                        kind: 'write-parameter',
                        target: { kind: 'track-send-level', trackId: source.id, busId: destination.id },
                        write: { shape: 'ramp-to', startTime: time, landTime: time, value: level },
                    },
                ]);
                expect(nativeLiveAutomationWriter.epoch).toBe(epoch);
            }
            expect(batches).toHaveLength(3);
        } finally {
            webSend.mockRestore();
            disarmNativeLiveAutomationWriter();
            setActionHistoryMetadataPort({
                record: () => [],
                markReverted: () => ({ status: 'unavailable' }),
                clear: () => undefined,
            });
            clearUndoHistory();
            resetActionReplayAuthority();
            clearActionHistory();
            clearHandlerRegistry();
            configureAutomergeStoragePort(null);
            removeCrdtDoc('root');
            Container.clear();
        }
    });

    it('leaves the installed send lane in charge and never stamps a new or retapped send', async () => {
        const { installed, source, destination } = installedBusSend(0.5);
        const returns: Track[] = [destination, { ...trackHolding([]), kind: 'bus', id: 'other-return' }];
        const lane: StoredAutomationLane = {
            ...hostedLane(FIRST_PLUGIN.id),
            id: 'return-level',
            parameterId: 'send:return',
            minValue: 0,
            maxValue: 1,
            points: [
                { beat: 0, value: 0.65, curve: 'step', tension: 0 },
                { beat: 2, value: 0.25, curve: 'step', tension: 0 },
            ],
        };
        const batches = await playingWith([lane], async () => applied, [source, ...returns], 0, [installed]);
        const target = { kind: 'track-send-level', trackId: source.id, busId: installed.busId };
        expect(batches[0]?.commands).toContainEqual({
            kind: 'write-parameter',
            target,
            write: { shape: 'step', time: 0, value: 0.65 },
        });
        const edited: Track = {
            ...source,
            sends: [
                { busId: installed.busId, preFader: false, level: 0 },
                { busId: 'other-return', preFader: false, level: 0.3 },
            ],
        };
        const publish = (track: Track) =>
            trackStore.set({ tracks: [track, ...returns], selectedTrackId: null, ghostClips: [] });

        publish(edited);
        automationStore.set({ lanes: [lane, { ...lane, id: 'other-level', parameterId: 'send:other-return' }] });
        await pump();
        expect(batches).toHaveLength(1);

        const pumpAt = (positionSeconds: number) =>
            pumpNativeLiveAutomationWriter({
                positionSeconds,
                loopWraps: 0,
                batchesApplied: 11,
                writerEpoch: nativeLiveAutomationWriter.epoch,
            });
        await pumpAt(45600 / SAMPLE_RATE);
        expect(batches.at(-1)?.commands).toContainEqual({
            kind: 'write-parameter',
            target,
            write: { shape: 'step', time: 1, value: 0.25 },
        });

        automationStore.set({ lanes: [] });
        const offTime = 48960 / SAMPLE_RATE;
        await pumpAt(offTime);
        expect(batches.at(-1)?.commands).toEqual([
            {
                kind: 'write-parameter',
                target,
                write: { shape: 'ramp-to', startTime: offTime, landTime: offTime, value: 0 },
            },
        ]);
        const unautomated = batches.length;
        publish({ ...source, sends: [{ busId: installed.busId, preFader: true, level: 0.4 }] });
        rearmNativeLiveAutomationWriterInPlace({ positionSeconds: 1.1, provenAfterBatch: 11 });
        await vi.waitFor(() => expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull());
        expect(batches).toHaveLength(unautomated);
    });

    it('stamps a base send edit where it is due even if the callback wraps before admission', async () => {
        const { installed, source, destination } = installedBusSend(0.5);
        const loopStartFrame = 48000;
        const loopEndFrame = 96000;
        const loopStart = loopStartFrame / SAMPLE_RATE;
        nativeLiveGraphSession.loopRegion = {
            enabled: true,
            startSeconds: loopStart,
            endSeconds: loopEndFrame / SAMPLE_RATE,
        };
        nativeLiveGraphSession.loopEnabled = true;
        const drained = Promise.withResolvers<AudioGraphApplyResult>();
        const batches = await playingWith([], () => drained.promise, [source, destination], loopStart, [installed]);
        const writerEpoch = nativeLiveAutomationWriter.epoch;
        trackStore.set({
            tracks: [{ ...source, sends: [{ busId: installed.busId, preFader: false, level: 0 }] }, destination],
            selectedTrackId: null,
            ghostClips: [],
        });
        const outgoing = pumpNativeLiveAutomationWriter({
            positionSeconds: (loopEndFrame - 64) / SAMPLE_RATE,
            loopWraps: 0,
            batchesApplied: 10,
            writerEpoch,
        });
        try {
            await vi.waitFor(() => expect(batches).toHaveLength(1));
            await pumpNativeLiveAutomationWriter({
                positionSeconds: (loopStartFrame + 64) / SAMPLE_RATE,
                loopWraps: 1,
                batchesApplied: 11,
                writerEpoch,
            });
        } finally {
            drained.resolve(applied);
            await outgoing;
        }
        await vi.waitFor(() => expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull());
        expect(batches).toHaveLength(1);
        expect(batches[0]?.commands).toEqual([
            {
                kind: 'write-parameter',
                target: { kind: 'track-send-level', trackId: source.id, busId: installed.busId },
                write: { shape: 'ramp-to', startTime: loopStart, landTime: loopStart, value: 0 },
            },
        ]);
    });

    it('retries a refused send edit and reissues it when a backward locate cuts the accepted stamp', async () => {
        const { installed, source, destination } = installedBusSend(0.5);
        let refuse = true;
        const batches = await playingWith(
            [],
            async () =>
                refuse ? { acceptance: 'rejected', application: 'not-applied', reason: 'test refusal' } : applied,
            [source, destination],
            0,
            [installed]
        );
        const pass = nativeLiveAutomationWriter.pass!;
        const oldRevision = pass.inputs.acceptedRevision;
        trackStore.set({
            tracks: [{ ...source, sends: [{ busId: destination.id, preFader: false, level: 0 }] }, destination],
            selectedTrackId: null,
            ghostClips: [],
        });
        const pumpAt = (positionSeconds: number) =>
            pumpNativeLiveAutomationWriter({
                positionSeconds,
                loopWraps: 0,
                batchesApplied: 10,
                writerEpoch: nativeLiveAutomationWriter.epoch,
            });
        const expected = (seconds: number) => ({
            kind: 'write-parameter',
            target: { kind: 'track-send-level', trackId: source.id, busId: destination.id },
            write: { shape: 'ramp-to', startTime: seconds, landTime: seconds, value: 0 },
        });
        await pumpAt(960 / SAMPLE_RATE);
        expect(batches.at(-1)?.commands).toEqual([expected(0.02)]);
        expect(pass.inputs.acceptedRevision).toBe(oldRevision);
        refuse = false;
        await pumpAt(1440 / SAMPLE_RATE);
        expect(batches.at(-1)?.commands).toEqual([expected(0.03)]);
        expect(pass.inputs.acceptedRevision).toBe(pass.inputs.revision);
        expect(pass.targets[0]?.queued).toContainEqual(
            expect.objectContaining({ startFrame: 1440, admittedBatch: 11 })
        );

        const locate = 480 / SAMPLE_RATE;
        expect(await repositionNativeLiveGraphSession({ positionSeconds: locate })).toEqual({
            outcome: 'repositioned',
        });
        await vi.waitFor(() => expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull());
        expect(batches).toHaveLength(4);
        expect(batches[2]?.commands).toEqual([{ kind: 'set-transport', playing: true, positionSeconds: locate }]);
        expect(batches[3]?.commands).toEqual([expected(locate)]);
    });

    it('marks the pass for a re-read when the solo mode changes through its owner', async () => {
        // A mode change re-plans solo, which writes to the registered engine.
        fillAudioEngineToken();
        await playingWith([]);
        const pass = nativeLiveAutomationWriter.pass!;
        const revision = pass.inputs.revision;

        setSoloMode('pfl');

        expect(pass.inputs.revision).toBe(revision + 1);
    });

    it('restores stored raw gain when the last fader lane is removed or switched off, atomically even at VCA zero', async () => {
        for (const change of ['remove', 'off'] as const) {
            for (const multiplier of [0, 1]) {
                disarmNativeLiveAutomationWriter();
                const track = { ...trackHolding([]), gain: 1.5, vcaGroupId: 'group' };
                const lane: StoredAutomationLane = {
                    ...hostedLane(FIRST_PLUGIN.id),
                    id: 'fader',
                    parameterId: 'gain',
                    minValue: -60,
                    maxValue: 12,
                    points: [{ beat: 0, value: -6, curve: 'step', tension: 0 }],
                };
                const vcaTrack = {
                    ...trackHolding([]),
                    id: 'group',
                    name: 'Group',
                    kind: 'vca' as const,
                    gain: multiplier,
                };
                let refused = false;
                const batches = await playingWith(
                    [lane],
                    async () => {
                        if (refused) {
                            return { acceptance: 'rejected', application: 'not-applied', reason: 'test refusal' };
                        }
                        return applied;
                    },
                    [track, vcaTrack]
                );
                const pass = nativeLiveAutomationWriter.pass!;
                const fader = pass.targets.find((slot) => slot.target.kind === 'track-fader')!;
                expect(fader.writes.some((write) => write.shape === 'step' && write.value !== track.gain)).toBe(true);
                const stamps = [...fader.queued];
                const revision = pass.inputs.acceptedRevision;
                if (change === 'remove') {
                    automationStore.set({ lanes: [] });
                } else {
                    trackStore.set({
                        tracks: [{ ...track, automationMode: 'off' }, vcaTrack],
                        selectedTrackId: null,
                        ghostClips: [],
                    });
                }
                const expected = [
                    {
                        kind: 'write-parameter',
                        target: { kind: 'track-fader', trackId: STRIP_ID },
                        write: { shape: 'hold', time: 0.02 },
                    },
                    {
                        kind: 'write-parameter',
                        target: { kind: 'track-fader', trackId: STRIP_ID },
                        write: { shape: 'step', time: 0.02, value: 1.5 },
                    },
                ];
                refused = true;
                await pump();
                expect(batches.at(-1)!.commands).toEqual(expected);
                expect(pass.targets).toContain(fader);
                expect(pass.inputs.acceptedRevision).toBe(revision);
                expect(pass.inputs.pending?.revision).toBeGreaterThan(revision);
                for (const [index, stamp] of stamps.entries()) {
                    expect(fader.queued[index]).toBe(stamp);
                }
                refused = false;
                await pump();
                expect(batches.at(-1)!.commands).toEqual(expected);
                expect(pass.inputs.acceptedRevision).toBeGreaterThan(revision);
                const updatedTrack = trackStore.value!.tracks[0]!;
                trackStore.set({
                    tracks: [updatedTrack, { ...vcaTrack, gain: 0.5 }],
                    selectedTrackId: null,
                    ghostClips: [],
                });
                await pump();
                expect(batches.at(-1)!.commands).toEqual([
                    { kind: 'set-vca-multiplier', vcaId: 'group', multiplier: 0.5 },
                    {
                        kind: 'write-parameter',
                        target: { kind: 'vca-fader', vcaId: 'group' },
                        write: { shape: 'step', time: 0.02, value: 0.5 },
                    },
                ]);
            }
        }
    });

    it('carries an unadmitted fader removal across a real re-arm and retires the outgoing observations', async () => {
        const track = { ...trackHolding([]), gain: 1.5 };
        const lane: StoredAutomationLane = {
            ...hostedLane(FIRST_PLUGIN.id),
            parameterId: 'gain',
            minValue: -60,
            maxValue: 12,
            points: [{ beat: 0, value: -6, curve: 'step', tension: 0 }],
        };
        const batches = await playingWith([lane], async () => applied, [track]);
        const outgoing = nativeLiveAutomationWriter.pass!;
        automationStore.set({ lanes: [] });
        rearmNativeLiveAutomationWriterInPlace({ positionSeconds: 0.02, provenAfterBatch: 11 });
        await vi.waitFor(() => expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull());
        expect(nativeLiveAutomationWriter.pass).not.toBe(outgoing);
        expect(batches.at(-1)!.commands).toEqual([
            {
                kind: 'write-parameter',
                target: { kind: 'track-fader', trackId: STRIP_ID },
                write: { shape: 'hold', time: 0.02 },
            },
            {
                kind: 'write-parameter',
                target: { kind: 'track-fader', trackId: STRIP_ID },
                write: { shape: 'step', time: 0.02, value: 1.5 },
            },
        ]);
        const revision = outgoing.inputs.revision;
        automationStore.set({ lanes: [lane] });
        expect(outgoing.inputs.revision).toBe(revision);
        expect(nativeLiveAutomationWriter.pass!.inputs.revision).toBeGreaterThan(
            nativeLiveAutomationWriter.pass!.inputs.acceptedRevision
        );
    });

    it.each(
        (['vca', 'mute', 'solo'] as const).flatMap((control) =>
            (['applied', 'not-applied'] as const).map((application) => ({ control, application }))
        )
    )(
        'restores a pending $control control after typed revert and re-arm following $application',
        async ({ control, application }) => {
            Container.clear();
            fillAudioEngineToken();
            installFreshRootDocument();
            clearHandlerRegistry();
            registerHandlerMap(getArrangementHandlers());
            clearUndoHistory();
            resetActionReplayAuthority();
            setActionHistoryMetadataPort({
                record: recordActionHistoryEntry,
                markReverted: markActionHistoryEntryReverted,
                clear: clearActionHistory,
            });
            // The native writer is under test; isolate the parallel Web Audio
            // outputs whose browser graph factories the shared context stub lacks.
            const audioEngine = readAudioEngine();
            const muteOutput = vi.spyOn(audioEngine, 'setTrackMute').mockImplementation(() => undefined);
            const soloOutput = vi.spyOn(audioEngine, 'setTrackSoloGate').mockImplementation(() => undefined);
            try {
                const track = { ...trackHolding([]), gain: 1.5, vcaGroupId: 'group', automationMode: 'off' as const };
                const soloSource = { ...trackHolding([]), id: 'solo-source', soloSafe: true };
                const other = { ...trackHolding([]), id: 'unrelated', soloSafe: true };
                const bystander: StoredAutomationLane = {
                    ...hostedLane(FIRST_PLUGIN.id),
                    id: 'unrelated-pan',
                    trackId: other.id,
                    parameterId: 'pan',
                    points: [
                        { beat: 0, value: 10, curve: 'step', tension: 0 },
                        { beat: 0.16, value: 20, curve: 'step', tension: 0 },
                    ],
                };
                const vcaTrack = { ...trackHolding([]), id: 'group', name: 'Group', kind: 'vca' as const, gain: 1 };
                // Command-model state begins at the acknowledged topology values.
                // This observes native commands, not rendered PCM or hardware output.
                const native = { multiplier: 1, rawGain: track.gain, muteGate: 1, soloGate: 1 };
                const acceptCommands = (batch: AudioGraphCommandBatch): void => {
                    for (const command of batch.commands) {
                        if (command.kind === 'set-vca-multiplier' && command.vcaId === 'group') {
                            native.multiplier = command.multiplier;
                        } else if (command.kind === 'set-strip-vca-multiplier' && command.trackId === STRIP_ID) {
                            native.multiplier = command.multiplier;
                        } else if (
                            command.kind === 'write-parameter' &&
                            command.target.kind !== 'vca-fader' &&
                            command.target.trackId === STRIP_ID &&
                            command.write.shape === 'step'
                        ) {
                            if (command.target.kind === 'track-fader') {
                                native.rawGain = command.write.value;
                            } else if (command.target.kind === 'track-mute-gate') {
                                native.muteGate = command.write.value;
                            } else if (command.target.kind === 'track-solo-gate') {
                                native.soloGate = command.write.value;
                            }
                        }
                    }
                };
                let pending = false;
                let settle!: (result: AudioGraphApplyResult) => void;
                let observed!: () => void;
                const sent = new Promise<void>((resolve) => {
                    observed = resolve;
                });
                const batches = await playingWith(
                    [bystander],
                    async (batch) => {
                        if (pending) {
                            observed();
                            return new Promise((resolve) => {
                                settle = (result) => {
                                    if (result.application === 'applied') {
                                        acceptCommands(batch);
                                    }
                                    resolve(result);
                                };
                            });
                        }
                        acceptCommands(batch);
                        return applied;
                    },
                    [track, soloSource, other, vcaTrack]
                );
                const changeControl = async (changed: boolean): Promise<void> => {
                    if (control === 'vca') {
                        const gain = changed ? 0.5 : 1;
                        const expectedGain = changed ? 1 : 0.5;
                        await executeAppAction({
                            type: 'setTrackGain',
                            payload: { trackId: 'group', gain, expectedGain },
                        });
                    } else if (control === 'mute') {
                        await executeAppAction({
                            type: 'muteTrack',
                            payload: { trackId: STRIP_ID, muted: changed, expectedMuted: !changed },
                        });
                    } else {
                        await executeAppAction({
                            type: 'soloTrack',
                            payload: { trackId: soloSource.id, soloed: changed },
                        });
                    }
                };
                pending = true;
                await changeControl(true);
                const outgoing = nativeLiveAutomationWriter.pass!;
                const acceptedRevision = outgoing.inputs.acceptedRevision;
                const preserved = outgoing.targets
                    .flatMap((slot) => slot.queued)
                    .filter((stamp) => stamp.startFrame >= 2880);
                expect(preserved.length).toBeGreaterThan(0);
                const flight = pump();
                await sent;
                let changedCommand: AudioGraphCommand = {
                    kind: 'set-vca-multiplier',
                    vcaId: 'group',
                    multiplier: 0.5,
                };
                let restoreCommand: AudioGraphCommand = {
                    kind: 'set-vca-multiplier',
                    vcaId: 'group',
                    multiplier: 1,
                };
                if (control !== 'vca') {
                    let kind: 'track-mute-gate' | 'track-solo-gate' = 'track-mute-gate';
                    if (control === 'solo') {
                        kind = 'track-solo-gate';
                    }
                    changedCommand = {
                        kind: 'write-parameter',
                        target: { kind, trackId: STRIP_ID },
                        write: { shape: 'step', time: 0.02, value: 0 },
                    };
                    restoreCommand = { ...changedCommand, write: { shape: 'step', time: 0.02, value: 1 } };
                }
                expect(batches.at(-1)!.commands).toContainEqual(changedCommand);
                await changeControl(false);
                expect(trackStore.value?.tracks.find((row) => row.id === 'group')?.gain).toBe(1);
                expect(trackStore.value?.tracks.find((row) => row.id === STRIP_ID)?.muted).toBe(false);
                expect(trackStore.value?.tracks.find((row) => row.id === soloSource.id)?.soloed).toBe(false);
                // Re-read reverted truth while the submitted controls are still unanswered.
                await pump();
                rearmNativeLiveAutomationWriterInPlace({ positionSeconds: 0.02, provenAfterBatch: 11 });
                const intermediate = nativeLiveAutomationWriter.pass!;
                const intermediateRevision = intermediate.inputs.acceptedRevision;
                // Another re-arm must carry the same unanswered controls onward.
                rearmNativeLiveAutomationWriterInPlace({ positionSeconds: 0.02, provenAfterBatch: 11 });
                const successor = nativeLiveAutomationWriter.pass!;
                const epoch = nativeLiveAutomationWriter.epoch;
                const unrelated = successor.targets.find(
                    (slot) => slot.target.kind !== 'vca-fader' && slot.target.trackId === other.id
                )!;
                const normalRearmWrites = unrelated.writes.filter((write) => {
                    if (write.shape === 'ramp-to') {
                        return write.startTime < 0.12;
                    }
                    return write.time < 0.12;
                });
                const successorBatchIndex = batches.length;
                expect(successor).not.toBe(outgoing);
                pending = false;
                let result: AudioGraphApplyResult = applied;
                if (application === 'not-applied') {
                    result = { acceptance: 'rejected', application: 'not-applied', reason: 'test refusal' };
                }
                settle(result);
                await flight;
                await vi.waitFor(() => expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull());
                const restored = batches.slice(successorBatchIndex).flatMap((batch) => batch.commands);
                if (application === 'applied') {
                    expect(restored).toContainEqual(restoreCommand);
                }
                const unrelatedCommands = restored.filter(
                    (command) =>
                        (command.kind === 'set-strip-vca-multiplier' && command.trackId !== STRIP_ID) ||
                        ((command.kind === 'write-parameter' || command.kind === 'write-device-parameter') &&
                            command.target.kind !== 'vca-fader' &&
                            command.target.trackId !== STRIP_ID)
                );
                expect(unrelatedCommands).toEqual(
                    normalRearmWrites.map((write) => ({
                        kind: 'write-parameter',
                        target: unrelated.target,
                        write,
                    }))
                );
                expect(native).toEqual({ multiplier: 1, rawGain: 1.5, muteGate: 1, soloGate: 1 });
                expect(native.rawGain * native.multiplier * native.muteGate * native.soloGate).toBe(1.5);
                expect(nativeLiveAutomationWriter.pass).toBe(successor);
                expect(nativeLiveAutomationWriter.epoch).toBe(epoch);
                expect(outgoing.inputs.acceptedRevision).toBe(acceptedRevision);
                expect(intermediate.inputs.acceptedRevision).toBe(intermediateRevision);
                expect(successor.inputs.strips.get(STRIP_ID)).toEqual({
                    multiplier: 1,
                    gain: 1.5,
                    muted: false,
                    soloGated: false,
                    soloed: false,
                    soloSafe: false,
                    vcaId: 'group',
                });
                expect(successor.targets).toContain(unrelated);
                expect(unrelated.cursor).toBe(normalRearmWrites.length);
                for (const stamp of preserved) {
                    expect(successor.targets.flatMap((slot) => slot.queued)).toContain(stamp);
                    expect(stamp.admittedBatch).toBe(11);
                }
                const count = batches.length;
                await pump();
                expect(batches).toHaveLength(count);
            } finally {
                muteOutput.mockRestore();
                soloOutput.mockRestore();
                disarmNativeLiveAutomationWriter();
                setActionHistoryMetadataPort({
                    record: () => [],
                    markReverted: () => ({ status: 'unavailable' }),
                    clear: () => undefined,
                });
                clearUndoHistory();
                resetActionReplayAuthority();
                clearActionHistory();
                clearHandlerRegistry();
                configureAutomergeStoragePort(null);
                removeCrdtDoc('root');
                Container.clear();
            }
        }
    );

    it('keeps disabled tracks muted and solo-gated across disableTrack during solo, clearSolos, and re-arm', async () => {
        Container.clear();
        fillAudioEngineToken();
        installFreshRootDocument();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: recordActionHistoryEntry,
            markReverted: markActionHistoryEntryReverted,
            clear: clearActionHistory,
        });
        const audioEngine = readAudioEngine();
        const muteOutput = vi.spyOn(audioEngine, 'setTrackMute').mockImplementation(() => undefined);
        const soloOutput = vi.spyOn(audioEngine, 'setTrackSoloGate').mockImplementation(() => undefined);
        try {
            const track = { ...trackHolding([]), gain: 0.8, automationMode: 'off' as const };
            const soloSource = { ...trackHolding([]), id: 'solo-source', automationMode: 'off' as const };
            const batches = await playingWith([], async () => applied, [track, soloSource]);

            await executeAppAction({ type: 'soloTrack', payload: { trackId: soloSource.id, soloed: true } });
            await pump();
            expect(nativeLiveAutomationWriter.pass?.inputs.strips.get(STRIP_ID)).toEqual({
                multiplier: 1,
                gain: 0.8,
                muted: false,
                soloGated: true,
                soloed: false,
                soloSafe: false,
                vcaId: null,
            });

            await executeAppAction({ type: 'disableTrack', payload: { trackId: STRIP_ID, disabled: true } });
            await executeAppAction({ type: 'clearSolos' });
            const beforeDisablePump = batches.length;
            await pump();

            const disableCommands = batches.slice(beforeDisablePump).flatMap((batch) => batch.commands);
            expect(disableCommands).toContainEqual({
                kind: 'write-parameter',
                target: { kind: 'track-mute-gate', trackId: STRIP_ID },
                write: { shape: 'step', time: 0.02, value: 0 },
            });
            expect(disableCommands).not.toContainEqual({
                kind: 'write-parameter',
                target: { kind: 'track-solo-gate', trackId: STRIP_ID },
                write: { shape: 'step', time: 0.02, value: 1 },
            });
            expect(nativeLiveAutomationWriter.pass?.inputs.strips.get(STRIP_ID)).toEqual({
                multiplier: 1,
                gain: 0.8,
                muted: true,
                soloGated: true,
                soloed: false,
                soloSafe: false,
                vcaId: null,
            });

            rearmNativeLiveAutomationWriterInPlace({ positionSeconds: 0.02, provenAfterBatch: 11 });
            await vi.waitFor(() => expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull());

            expect(nativeLiveAutomationWriter.pass?.inputs.strips.get(STRIP_ID)).toEqual({
                multiplier: 1,
                gain: 0.8,
                muted: true,
                soloGated: true,
                soloed: false,
                soloSafe: false,
                vcaId: null,
            });
        } finally {
            muteOutput.mockRestore();
            soloOutput.mockRestore();
            disarmNativeLiveAutomationWriter();
            setActionHistoryMetadataPort({
                record: () => [],
                markReverted: () => ({ status: 'unavailable' }),
                clear: () => undefined,
            });
            clearUndoHistory();
            resetActionReplayAuthority();
            clearActionHistory();
            clearHandlerRegistry();
            configureAutomergeStoragePort(null);
            removeCrdtDoc('root');
            Container.clear();
        }
    });

    it('replays raw gain after the owning typed VCA action with a gain lane, without one and with automation off', async () => {
        Container.clear();
        fillAudioEngineToken();
        installFreshRootDocument();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: recordActionHistoryEntry,
            markReverted: markActionHistoryEntryReverted,
            clear: clearActionHistory,
        });
        try {
            for (const { automationMode, withLane } of [
                { automationMode: 'read', withLane: true },
                { automationMode: 'read', withLane: false },
                { automationMode: 'off', withLane: true },
            ] as const) {
                disarmNativeLiveAutomationWriter();
                const track = { ...trackHolding([FIRST_PLUGIN]), gain: 1.5, vcaGroupId: 'group', automationMode };
                const vcaTrack = { ...trackHolding([]), id: 'group', name: 'Group', kind: 'vca' as const, gain: 0 };
                trackStore.set({ tracks: [track, vcaTrack], selectedTrackId: null, ghostClips: [] });
                const batches: AudioGraphCommandBatch[] = [];
                nativeLiveGraphSession.backend = {
                    backendId: 'vca-real-store',
                    apply: async (batch) => {
                        batches.push(batch);
                        return applied;
                    },
                    dispose: () => undefined,
                };
                const lanes: StoredAutomationLane[] = [];
                if (withLane) {
                    lanes.push({
                        ...hostedLane(FIRST_PLUGIN.id),
                        id: 'fader',
                        parameterId: 'gain',
                        minValue: -60,
                        maxValue: 12,
                        points: [{ beat: 0, value: 0, curve: 'step', tension: 0 }],
                    });
                }
                automationStore.set({ lanes });
                armNativeLiveAutomationWriter({
                    stripTracks: [track],
                    sampleRate: SAMPLE_RATE,
                    programmeEndSeconds: 8,
                    positionSeconds: 0,
                    provenAfterBatch: null,
                });
                await vi.waitFor(() => expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull());
                await executeAppAction({
                    type: 'setTrackGain',
                    payload: { trackId: 'group', gain: 0.5, expectedGain: 0 },
                });
                await pump();
                expect(batches.at(-1)!.commands).toEqual([
                    { kind: 'set-vca-multiplier', vcaId: 'group', multiplier: 0.5 },
                    {
                        kind: 'write-parameter',
                        target: { kind: 'vca-fader', vcaId: 'group' },
                        write: { shape: 'step', value: 0.5, time: 0.02 },
                    },
                ]);
                await undo();
                await pump();
                expect(batches.at(-1)!.commands[0]).toEqual({
                    kind: 'set-vca-multiplier',
                    vcaId: 'group',
                    multiplier: 0,
                });
                await redo();
                await pump();
                expect(batches.at(-1)!.commands[0]).toEqual({
                    kind: 'set-vca-multiplier',
                    vcaId: 'group',
                    multiplier: 0.5,
                });
                await executeAppAction({ type: 'setTrackVca', payload: { trackId: STRIP_ID, vcaTrackId: null } });
                await pump();
                expect(batches.at(-1)!.commands).toContainEqual({
                    kind: 'set-strip-vca-assignment',
                    trackId: STRIP_ID,
                    vcaId: null,
                });
            }
        } finally {
            disarmNativeLiveAutomationWriter();
            setActionHistoryMetadataPort({
                record: () => [],
                markReverted: () => ({ status: 'unavailable' }),
                clear: () => undefined,
            });
            clearUndoHistory();
            resetActionReplayAuthority();
            clearActionHistory();
            clearHandlerRegistry();
            configureAutomergeStoragePort(null);
            removeCrdtDoc('root');
            Container.clear();
        }
    });
});

function armOverTheFirstPlugin(): void {
    armNativeLiveAutomationWriter({
        stripTracks: [trackHolding([FIRST_PLUGIN])],
        sampleRate: SAMPLE_RATE,
        programmeEndSeconds: 8,
        positionSeconds: 0,
        provenAfterBatch: null,
    });
}

describe('rearmNativeLiveAutomationWriterInPlace', () => {
    it('carries a plugin spliced into the chain after the pass was armed', () => {
        armOverTheFirstPlugin();

        expect(passDeviceIds()).toEqual([FIRST_PLUGIN.id]);

        publishProjectChain([FIRST_PLUGIN, SECOND_PLUGIN]);
        publishEngineChain([FIRST_PLUGIN.id, SECOND_PLUGIN.id]);

        rearmNativeLiveAutomationWriterInPlace({ provenAfterBatch: 4 });

        // Without this the strip is stranded: the pass carries no stamp for the
        // new plugin, while the tick path reads it as the engine's and stops
        // writing it over IPC — so neither engine drives it until the next play.
        expect(passDeviceIds()).toEqual([FIRST_PLUGIN.id, SECOND_PLUGIN.id]);
    });

    it('keeps the strip set the session built when a strip leaves project truth', () => {
        armOverTheFirstPlugin();

        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });

        rearmNativeLiveAutomationWriterInPlace({ provenAfterBatch: 4 });

        // `carriedStripIds` still names the strip, so dropping it here would
        // leave its devices driven by neither engine.
        expect(nativeLiveAutomationWriter.pass?.stripTracks.map((track) => track.id)).toEqual([STRIP_ID]);
    });
});

describe('repositionNativeLiveGraphSession', () => {
    beforeEach(() => {
        nativeLiveGraphSession.backend = {
            backendId: 'rearm-spec',
            apply: () =>
                Promise.resolve({ acceptance: 'accepted', application: 'applied', runtimeRevision: 1, reports: [] }),
            dispose: () => undefined,
        };
        nativeLiveGraphSession.rolling = true;
        nativeLiveGraphSession.pending = Promise.resolve();
    });

    afterEach(() => {
        nativeLiveGraphSession.backend = null;
        nativeLiveGraphSession.rolling = false;
    });

    it('re-arms the locate against the chain the store holds, not the one the pass was taken on', async () => {
        armOverTheFirstPlugin();

        publishProjectChain([FIRST_PLUGIN, SECOND_PLUGIN]);
        publishEngineChain([FIRST_PLUGIN.id, SECOND_PLUGIN.id]);

        await repositionNativeLiveGraphSession({ positionSeconds: 2 });

        // A locate is an arm, and an arm clears the re-read the pass owed. Arming
        // it against the pass's own strip objects would drop that request while
        // leaving the plugin behind it stamped by nobody.
        expect(passDeviceIds()).toEqual([FIRST_PLUGIN.id, SECOND_PLUGIN.id]);
    });
});
