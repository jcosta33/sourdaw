import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import {
    configureAutomergeStoragePort,
    resetAutomergeStorageProjections,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore, type Track } from '#/modules/Arrangement/stores';
import { createTrack, setVcaRuntimeProjectionDependencies } from '#/modules/Arrangement/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { createCrdtDoc, registerCrdtStorageRuntime, removeCrdtDoc } from '#/modules/CrdtDocument/useCases';

import {
    type AudioGraphBackend,
    type AudioGraphCommandBatch,
    type AudioGraphHostedParameterTouchCommand,
    type NativeHostedParameterTouchReceipt,
} from '../../../models/AudioGraphBackend';
import { stoppedEngineTransportPosition, type EngineTransportPosition } from '../../../models/EngineTransportPosition';
import { offlineDeviceParameterLawState } from '../../../repositories/offlineScheduler/offlineDeviceParameterLawState';
import { offlinePpqEndpointProjectorState } from '../../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';
import { configureAudioDeviceRuntimeSink } from '../../configureAudioDeviceRuntimeSink';
import { applyNativeHostedParameterTouch } from '../applyNativeHostedParameterTouch';
import { armNativeLiveAutomationWriter } from '../armNativeLiveAutomationWriter';
import { disarmNativeLiveAutomationWriter } from '../disarmNativeLiveAutomationWriter';
import { isNativeHostedTouchHeld } from '../isNativeHostedTouchHeld';
import { liveAutomationTargetKey } from '../liveAutomationTargetKey';
import { nativeEnginePlayheadFeed, pollNativeEnginePlayheadOnce } from '../nativeEnginePlayheadFeedState';
import { nativeHostedTouchOwners } from '../nativeHostedTouchOwners';
import { nativeLiveAutomationWriter } from '../nativeLiveAutomationWriterState';
import { nativeLiveGraphSession } from '../nativeLiveGraphSessionState';

const positionReads = vi.hoisted(() => ({ read: vi.fn<() => Promise<EngineTransportPosition>>() }));
vi.mock('../../../repositories/engineTransport/getEngineTransportPosition', () => ({
    getEngineTransportPosition: () => positionReads.read(),
}));

type Command = AudioGraphHostedParameterTouchCommand;
const target = { kind: 'device-parameter', trackId: 'track', deviceId: 'device', parameterId: '4' } as const;
function command(gesture: number, operation: Command['operation']): Command {
    const identity = {
        kind: 'hosted-parameter-touch',
        target,
        instanceId: 'instance',
        generation: 55,
        gesture,
    } as const;
    return operation === 'release' ? { ...identity, operation } : { ...identity, operation, value: 0.7 };
}
let replies: NativeHostedParameterTouchReceipt[];
let fence: number;
function reply(
    gesture: number,
    operation: Command['operation'],
    disposition: 'applied' | 'unobserved' | 'refused',
    ownership: 'none' | 'matching' | 'different' = 'none'
): NativeHostedParameterTouchReceipt {
    const identity = { instanceId: 'instance', generation: 55, gesture, operation };
    if (disposition === 'applied') {
        return { ...identity, disposition, frame: 36_000, loopWraps: 2, beat: 7, sampleRate: 48_000 };
    }
    if (disposition === 'refused') {
        return { ...identity, disposition, reason: 'native refusal', ownership };
    }
    return { ...identity, disposition, reason: 'callback unobserved' };
}
const apply = vi.fn<AudioGraphBackend['apply']>(async () => ({
    acceptance: 'accepted',
    application: 'applied',
    runtimeRevision: 1,
    reports: [],
    engineIncarnation: 'engine:1',
    admittedBatch: ++fence,
    hostedParameterTouches: replies,
}));

describe('callback-owned hosted Touch arbitration', () => {
    beforeEach(() => {
        fence = 0;
        replies = [];
        nativeHostedTouchOwners.clear();
        nativeLiveAutomationWriter.pass = null;
        nativeLiveAutomationWriter.pendingRearm = null;
        nativeLiveGraphSession.pending = Promise.resolve();
        nativeLiveGraphSession.backend = { backendId: 'native-test-boundary', apply, dispose: () => {} };
        nativeLiveGraphSession.rolling = true;
        nativeLiveGraphSession.carriedStripIds = new Set(['track']);
        nativeLiveGraphSession.nativeChainByStripId = new Map([['track', ['device']]]);
    });
    afterEach(() => {
        nativeHostedTouchOwners.clear();
        nativeLiveGraphSession.backend = null;
        nativeLiveGraphSession.rolling = false;
        nativeLiveGraphSession.carriedStripIds = new Set();
        nativeLiveGraphSession.nativeChainByStripId = new Map();
        nativeLiveAutomationWriter.pendingRearm = null;
    });

    it('never promotes queue admission into recording authority and reconciles an uncertain terminal', async () => {
        expect((await applyNativeHostedParameterTouch(command(1, 'acquire'), () => true)).disposition).toBe(
            'unobserved'
        );
        expect(isNativeHostedTouchHeld(target)).toBe(true);
        replies = [reply(1, 'release', 'refused', 'none')];
        await applyNativeHostedParameterTouch(command(1, 'release'), () => true);
        expect(isNativeHostedTouchHeld(target)).toBe(false);
        expect(nativeLiveAutomationWriter.pendingRearm).toEqual({ provenAfterBatch: 2 });
    });

    it('retires an unobserved mask on activation replacement within the same session epoch', async () => {
        let current = true;
        replies = [reply(1, 'acquire', 'unobserved')];
        await applyNativeHostedParameterTouch(command(1, 'acquire'), () => current);
        expect(isNativeHostedTouchHeld(target)).toBe(true);
        current = false;
        expect(isNativeHostedTouchHeld(target)).toBe(false);
        expect(nativeLiveAutomationWriter.pendingRearm).toEqual({ provenAfterBatch: null });
    });

    it('does not refresh or evict a different current owner on an applied old terminal', async () => {
        replies = [reply(2, 'acquire', 'applied')];
        await applyNativeHostedParameterTouch(command(2, 'acquire'), () => true);
        const current = nativeHostedTouchOwners.get(liveAutomationTargetKey(target));
        const epoch = nativeLiveAutomationWriter.epoch;
        replies = [reply(1, 'release', 'applied')];
        await applyNativeHostedParameterTouch(command(1, 'release'), () => true);
        expect(nativeHostedTouchOwners.get(liveAutomationTargetKey(target))).toBe(current);
        expect(isNativeHostedTouchHeld(target)).toBe(true);
        expect(nativeLiveAutomationWriter.epoch).toBe(epoch);
        expect(nativeLiveAutomationWriter.pendingRearm).toBeNull();
    });

    it('keeps B owned across refused takeover and stale A finish, then releases B', async () => {
        replies = [reply(2, 'acquire', 'applied')];
        const acquired = await applyNativeHostedParameterTouch(command(2, 'acquire'), () => true);
        expect(acquired).toMatchObject({ disposition: 'applied', beat: 7, loopWraps: 2 });
        replies = [reply(1, 'acquire', 'refused', 'different')];
        await applyNativeHostedParameterTouch(command(1, 'acquire'), () => true);
        replies = [reply(1, 'release', 'refused', 'different')];
        await applyNativeHostedParameterTouch(command(1, 'release'), () => true);
        expect(isNativeHostedTouchHeld(target)).toBe(true);
        replies = [reply(2, 'write', 'applied')];
        expect((await applyNativeHostedParameterTouch(command(2, 'write'), () => true)).disposition).toBe('applied');
        replies = [reply(2, 'release', 'applied')];
        await applyNativeHostedParameterTouch(command(2, 'release'), () => true);
        expect(isNativeHostedTouchHeld(target)).toBe(false);
    });
});

describe('hosted Touch release after real writer source retirement', () => {
    beforeEach(() => {
        fillCommandRegisteredPorts();
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        resetAutomergeStorageProjections('root');
        setVcaRuntimeProjectionDependencies({ reconcileVcaRuntimeGain: vi.fn() });
        nativeHostedTouchOwners.clear();
        disarmNativeLiveAutomationWriter();
        nativeLiveGraphSession.pending = Promise.resolve();
        nativeLiveGraphSession.rolling = true;
        nativeLiveGraphSession.loopRegion = null;
        nativeLiveGraphSession.loopEnabled = false;
        nativeLiveGraphSession.carriedStripIds = new Set(['track']);
        nativeLiveGraphSession.nativeChainByStripId = new Map([['track', ['device']]]);
        offlineDeviceParameterLawState.acceptsExternalPluginParameter = (_instance, id) => id === '4' || id === '7';
        offlineDeviceParameterLawState.clampExternalPluginValue = ({ value }) => value;
        offlineDeviceParameterLawState.quantiseValue = ({ value }) => value;
        offlinePpqEndpointProjectorState.project = ({ startPpq, endPpq, sampleRate }) => {
            const startSamples = Math.round(startPpq * 0.5 * sampleRate);
            const endSamples = Math.round(endPpq * 0.5 * sampleRate);
            return {
                startSamples,
                endSamples,
                durationSamples: endSamples - startSamples,
                startSeconds: startSamples / sampleRate,
                endSeconds: endSamples / sampleRate,
                durationSeconds: (endSamples - startSamples) / sampleRate,
            };
        };
        nativeEnginePlayheadFeed.running = false;
        nativeEnginePlayheadFeed.epoch += 1;
        nativeEnginePlayheadFeed.inFlightEpoch = null;
        nativeEnginePlayheadFeed.reading = null;
        positionReads.read.mockReset();
    });

    afterEach(() => {
        disarmNativeLiveAutomationWriter();
        nativeHostedTouchOwners.clear();
        nativeLiveGraphSession.backend = null;
        nativeLiveGraphSession.rolling = false;
        nativeLiveGraphSession.carriedStripIds = new Set();
        nativeLiveGraphSession.nativeChainByStripId = new Map();
        nativeEnginePlayheadFeed.running = false;
        nativeEnginePlayheadFeed.epoch += 1;
        offlinePpqEndpointProjectorState.project = null;
        offlineDeviceParameterLawState.acceptsExternalPluginParameter = null;
        offlineDeviceParameterLawState.clampExternalPluginValue = null;
        offlineDeviceParameterLawState.quantiseValue = null;
        automationStore.set({ lanes: [] });
        trackStore.set(null);
    });

    it('readmits the fresh curve after retirement re-arm pumps before terminal ACK, retaining neighbor stamps', async () => {
        const strip: Track = {
            ...createTrack({ id: 'track', name: 'Touch fixture', kind: 'audio', withoutDefaultDevice: true }),
            devices: [
                {
                    id: 'device',
                    name: 'Hosted',
                    type: 'external-plugin',
                    bypassed: false,
                    parameterValues: {},
                    externalInstanceId: 'instance',
                },
            ],
        };
        trackStore.set({ tracks: [strip], selectedTrackId: null, ghostClips: [] });
        automationStore.set({
            lanes: ['4', '7'].map<NonNullable<typeof automationStore.value>['lanes'][number]>((parameterId) => ({
                id: `lane-${parameterId}`,
                trackId: 'track',
                parameterId: `device:${parameterId}`,
                parameterName: parameterId,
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
            })),
        });
        let admittedBatch = 0;
        let releaseFence = 0;
        const batches: AudioGraphCommandBatch[] = [];
        nativeLiveGraphSession.backend = {
            backendId: 'real-hosted-touch-writer',
            apply: async (batch) => {
                batches.push(batch);
                const touch = batch.commands.find((entry) => entry.kind === 'hosted-parameter-touch');
                admittedBatch += 1;
                if (touch?.operation === 'release') {
                    releaseFence = admittedBatch;
                }
                return {
                    acceptance: 'accepted',
                    application: 'applied',
                    runtimeRevision: 1,
                    reports: [],
                    engineIncarnation: 'engine:1',
                    admittedBatch,
                    hostedParameterTouches: touch ? [reply(touch.gesture, touch.operation, 'applied')] : [],
                };
            },
            dispose: () => {},
        };
        let sourceCurrent = true;
        await applyNativeHostedParameterTouch(command(1, 'acquire'), () => sourceCurrent);
        armNativeLiveAutomationWriter({
            stripTracks: [strip],
            sampleRate: 48_000,
            programmeEndSeconds: 8,
            positionSeconds: 0.75,
            provenAfterBatch: admittedBatch,
        });
        await vi.waitFor(() => expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull());
        expect(
            nativeLiveAutomationWriter.pass?.targets.some(
                (slot) => liveAutomationTargetKey(slot.target) === liveAutomationTargetKey(target)
            )
        ).toBe(false);

        sourceCurrent = false;
        expect(isNativeHostedTouchHeld(target)).toBe(false);
        expect(nativeLiveAutomationWriter.pendingRearm).toEqual({ provenAfterBatch: null });
        const beforeRetirement = batches.length;
        positionReads.read.mockResolvedValue({
            ...stoppedEngineTransportPosition,
            running: true,
            playing: true,
            engineIncarnation: 'engine:1',
            positionSeconds: 0.75,
            playheadFrame: 36_000,
            loopWraps: 0,
            batchesApplied: admittedBatch,
        });
        nativeEnginePlayheadFeed.running = true;
        pollNativeEnginePlayheadOnce();
        await vi.waitFor(() => {
            expect(nativeLiveAutomationWriter.pendingRearm).toBeNull();
            expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull();
            expect(batches.slice(beforeRetirement).flatMap((batch) => batch.commands)).toContainEqual({
                kind: 'write-device-parameter',
                target,
                write: { shape: 'step', time: 0.75, value: 0.2 },
            });
        });
        const retiredStamps = [
            ...nativeLiveAutomationWriter.pass!.targets.find(
                (slot) => liveAutomationTargetKey(slot.target) === liveAutomationTargetKey(target)
            )!.queued,
        ];
        const neighbor = { ...target, parameterId: '7' };
        const neighborStamps = [
            ...nativeLiveAutomationWriter.pass!.targets.find(
                (slot) => liveAutomationTargetKey(slot.target) === liveAutomationTargetKey(neighbor)
            )!.queued,
        ];
        expect(retiredStamps).not.toHaveLength(0);
        expect(neighborStamps).not.toHaveLength(0);
        const beforeRelease = batches.length;
        expect((await applyNativeHostedParameterTouch(command(1, 'release'), () => true)).disposition).toBe('applied');
        await vi.waitFor(() => {
            expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull();
            expect(batches.slice(beforeRelease + 1).flatMap((batch) => batch.commands)).toContainEqual({
                kind: 'write-device-parameter',
                target,
                write: { shape: 'step', time: 0.75, value: 0.2 },
            });
        });
        const targets = nativeLiveAutomationWriter.pass!.targets;
        const resumed = targets.find(
            (slot) => liveAutomationTargetKey(slot.target) === liveAutomationTargetKey(target)
        )!;
        expect(
            resumed.queued.every((stamp) => stamp.admittedBatch !== null && stamp.admittedBatch > releaseFence)
        ).toBe(true);
        for (const stamp of retiredStamps) {
            expect(resumed.queued).not.toContain(stamp);
        }
        const preserved = targets.find(
            (slot) => liveAutomationTargetKey(slot.target) === liveAutomationTargetKey(neighbor)
        )!;
        for (const stamp of neighborStamps) {
            expect(preserved.queued).toContain(stamp);
        }
        expect(nativeHostedTouchOwners.has(liveAutomationTargetKey(target))).toBe(false);
    });
});
