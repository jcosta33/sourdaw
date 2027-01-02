import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { type ClapAuxReturn } from '#/modules/Routing/events';
import {
    rememberClapAuxReturnWitness,
    resetClapAuxReturnWitnesses,
    restoreClapAuxReturnFromProject,
} from '#/modules/Routing/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';

import {
    type AudioGraphApplyResult,
    type AudioGraphBackend,
    type AudioGraphCommand,
} from '../../../models/AudioGraphBackend';
import { type EngineTransportPosition } from '../../../models/EngineTransportPosition';
import { getEngineTransportPosition } from '../../../repositories/engineTransport/getEngineTransportPosition';
import { nativeClapAuxReturnStatusStore } from '../../../stores/nativeClapAuxReturnStatusStore';
import { createWebAudioOfflineBackend } from '../../offlineRender/createWebAudioOfflineBackend';
import { refuseUnsupportedClapAuxReturn } from '../../offlineRender/refuseUnsupportedClapAuxReturn';
import { admitNativeClapAuxReturn } from '../admitNativeClapAuxReturn';
import { clearParkedNativeClapAuxReturn } from '../clearParkedNativeClapAuxReturn';
import { nativeLiveGraphSession } from '../nativeLiveGraphSessionState';
import { captureLiveClapAuxReturnRemoval } from '../requestLiveClapAuxReturnRemoval';

vi.mock('../../../repositories/engineTransport/getEngineTransportPosition', () => ({
    getEngineTransportPosition: vi.fn(),
}));

const ENGINE_INCARNATION = '12345678-1234-4234-8234-123456789abc:1';

const VST3_ROUTE: ClapAuxReturn = {
    sourceTrackId: 'keys',
    deviceId: 'instrument',
    pluginId: 'vst3-harness',
    direction: 'output',
    portName: 'Mono Return',
    busId: 'return',
};

const WITNESS = { instanceId: 'loaded-vst3', layoutWitness: '57', name: 'Mono Return' };

function makeParkedPosition(overrides: Partial<EngineTransportPosition> = {}): EngineTransportPosition {
    return {
        running: true,
        playing: false,
        positionSeconds: 0,
        playheadFrame: 0,
        loopWraps: 0,
        batchesApplied: 5,
        tempo: 120,
        timeSigNum: 4,
        timeSigDenom: 4,
        masterPeak: 0,
        stripPeaks: {},
        tunerTelemetry: {},
        engineIncarnation: ENGINE_INCARNATION,
        ...overrides,
    };
}

function seedVst3Project(withWitness: boolean): void {
    const source = {
        ...createTrack({ id: 'keys', name: 'Keys', kind: 'midi', withoutDefaultDevice: true }),
        devices: [
            {
                id: 'instrument',
                name: 'VST3 Harness',
                type: 'external-plugin',
                bypassed: false,
                parameterValues: {},
                externalPluginId: 'vst3-harness',
                externalInstanceId: 'loaded-vst3',
            },
        ],
    };
    const bus = createTrack({ id: 'return', name: 'Return Bus', kind: 'bus' });
    trackStore.set({ tracks: [source, bus], selectedTrackId: null, ghostClips: [] });
    restoreClapAuxReturnFromProject(VST3_ROUTE);
    if (withWitness) {
        rememberClapAuxReturnWitness(VST3_ROUTE, WITNESS);
    }
}

function makeFakeBackend(
    applyImpl: (batch: { commands: readonly AudioGraphCommand[] }) => Promise<AudioGraphApplyResult>
) {
    const apply = vi.fn(applyImpl);
    const backend: AudioGraphBackend = {
        backendId: 'native/live',
        apply,
        dispose: vi.fn(),
    };
    return { backend, apply };
}

describe('VST3 auxiliary return live admission, disconnect, and offline refusal', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        transportStore.set(defaultTransportState);
        nativeLiveGraphSession.backend = null;
        nativeLiveGraphSession.rolling = false;
        nativeLiveGraphSession.pending = Promise.resolve();
        nativeClapAuxReturnStatusStore.set({});
        resetClapAuxReturnWitnesses();
        restoreClapAuxReturnFromProject(null);
    });

    afterEach(() => {
        nativeLiveGraphSession.backend = null;
        nativeLiveGraphSession.rolling = false;
        nativeLiveGraphSession.pending = Promise.resolve();
        nativeClapAuxReturnStatusStore.set({});
        resetClapAuxReturnWitnesses();
        restoreClapAuxReturnFromProject(null);
        transportStore.set(defaultTransportState);
        trackStore.set(null);
    });

    it('admits a witnessed VST3 return via connect-vst3-aux-return and records active admission', async () => {
        seedVst3Project(true);
        const topology: AudioGraphApplyResult = {
            acceptance: 'accepted',
            application: 'applied',
            runtimeRevision: 1,
            admittedBatch: 5,
            engineIncarnation: ENGINE_INCARNATION,
            reports: [],
        };
        const { backend, apply } = makeFakeBackend(async () => ({
            acceptance: 'accepted',
            application: 'applied',
            runtimeRevision: 2,
            admittedBatch: 6,
            engineIncarnation: ENGINE_INCARNATION,
            reports: [],
        }));
        vi.mocked(getEngineTransportPosition)
            .mockResolvedValueOnce(makeParkedPosition({ batchesApplied: 5 }))
            .mockResolvedValueOnce(
                makeParkedPosition({ batchesApplied: 6, clapAuxReturnReadiness: { return: 'ready' } })
            );

        await admitNativeClapAuxReturn(backend, topology);

        expect(apply).toHaveBeenCalledExactlyOnceWith({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'connect-vst3-aux-return',
                    sourceTrackId: 'keys',
                    busId: 'return',
                    source: {
                        deviceId: 'instrument',
                        instanceId: 'loaded-vst3',
                        layoutWitness: '57',
                        portName: 'Mono Return',
                    },
                },
            ],
        });
        expect(nativeClapAuxReturnStatusStore.value?.return).toEqual({
            route: VST3_ROUTE,
            active: true,
            reason: null,
            witness: WITNESS,
            admission: {
                engineIncarnation: ENGINE_INCARNATION,
                batchesApplied: 6,
                connectedBatch: 6,
            },
        });
    });

    it('detaches a staged VST3 return via disconnect-vst3-aux-return on readiness failure', async () => {
        seedVst3Project(true);
        const topology: AudioGraphApplyResult = {
            acceptance: 'accepted',
            application: 'applied',
            runtimeRevision: 1,
            admittedBatch: 5,
            engineIncarnation: ENGINE_INCARNATION,
            reports: [],
        };
        const { backend, apply } = makeFakeBackend(async () => ({
            acceptance: 'accepted',
            application: 'applied',
            runtimeRevision: 2,
            admittedBatch: 6,
            engineIncarnation: ENGINE_INCARNATION,
            reports: [],
        }));
        vi.mocked(getEngineTransportPosition)
            .mockResolvedValueOnce(makeParkedPosition({ batchesApplied: 5 }))
            .mockResolvedValueOnce(
                makeParkedPosition({
                    batchesApplied: 6,
                    clapAuxReturnReadiness: { return: 'needs-latency-alignment' },
                })
            );

        await admitNativeClapAuxReturn(backend, topology);

        expect(apply).toHaveBeenCalledTimes(2);
        expect(apply).toHaveBeenNthCalledWith(2, {
            schemaVersion: 1,
            commands: [
                {
                    kind: 'disconnect-vst3-aux-return',
                    busId: 'return',
                    engineIncarnation: ENGINE_INCARNATION,
                },
            ],
        });
        expect(nativeClapAuxReturnStatusStore.value?.return).toMatchObject({
            route: VST3_ROUTE,
            active: false,
            reason: 'This return needs latency alignment at the instrument or receiving Bus.',
        });
    });

    it('refuses a VST3 return without a live output witness using the VST3 message', async () => {
        seedVst3Project(false);
        const topology: AudioGraphApplyResult = {
            acceptance: 'accepted',
            application: 'applied',
            runtimeRevision: 1,
            admittedBatch: 5,
            engineIncarnation: ENGINE_INCARNATION,
            reports: [],
        };
        const { backend, apply } = makeFakeBackend(async () => ({
            acceptance: 'accepted',
            application: 'applied',
            runtimeRevision: 2,
            reports: [],
        }));

        await admitNativeClapAuxReturn(backend, topology);

        expect(apply).not.toHaveBeenCalled();
        expect(nativeClapAuxReturnStatusStore.value?.return).toMatchObject({
            route: VST3_ROUTE,
            active: false,
            reason: 'Select the auxiliary output on the currently loaded VST3 instrument.',
        });
    });

    it('clears a parked admitted VST3 return via disconnect-vst3-aux-return', async () => {
        seedVst3Project(true);
        const { backend, apply } = makeFakeBackend(async () => ({
            acceptance: 'accepted',
            application: 'applied',
            runtimeRevision: 3,
            reports: [],
        }));
        nativeLiveGraphSession.backend = backend;
        nativeLiveGraphSession.rolling = false;
        nativeClapAuxReturnStatusStore.set({
            return: {
                route: VST3_ROUTE,
                active: true,
                reason: null,
                witness: WITNESS,
                admission: {
                    engineIncarnation: ENGINE_INCARNATION,
                    batchesApplied: 6,
                    connectedBatch: 6,
                },
            },
        });

        await clearParkedNativeClapAuxReturn(VST3_ROUTE);

        expect(apply).toHaveBeenCalledExactlyOnceWith({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'disconnect-vst3-aux-return',
                    busId: 'return',
                    engineIncarnation: ENGINE_INCARNATION,
                },
            ],
        });
        expect(nativeClapAuxReturnStatusStore.value).toEqual({});
    });

    it('removes a rolling admitted VST3 return via disconnect-vst3-aux-return with connectedBatch', async () => {
        seedVst3Project(true);
        const { backend, apply } = makeFakeBackend(async () => ({
            acceptance: 'accepted',
            application: 'applied',
            runtimeRevision: 4,
            admittedBatch: 9,
            engineIncarnation: ENGINE_INCARNATION,
            reports: [],
        }));
        nativeLiveGraphSession.backend = backend;
        nativeLiveGraphSession.rolling = true;
        transportStore.set({ ...defaultTransportState, isPlaying: true });
        const status = {
            route: VST3_ROUTE,
            active: true,
            reason: null,
            witness: WITNESS,
            admission: {
                engineIncarnation: ENGINE_INCARNATION,
                batchesApplied: 6,
                connectedBatch: 6,
            },
        };
        nativeClapAuxReturnStatusStore.set({ return: status });
        vi.mocked(getEngineTransportPosition).mockResolvedValueOnce(
            makeParkedPosition({ playing: true, batchesApplied: 9, clapAuxReturnReadinessComplete: true })
        );

        const remove = captureLiveClapAuxReturnRemoval(VST3_ROUTE, status);
        if (!remove) {
            throw new Error('Expected VST3 live removal capture');
        }
        const removal = await remove(
            () => true,
            () => null
        );
        expect(removal.outcome).toBe('disconnected');
        expect(apply).toHaveBeenCalledExactlyOnceWith({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'disconnect-vst3-aux-return',
                    busId: 'return',
                    engineIncarnation: ENGINE_INCARNATION,
                    connectedBatch: 6,
                },
            ],
        });
        if (removal.outcome === 'disconnected') {
            removal.receipt.saved();
        }
        expect(nativeClapAuxReturnStatusStore.value).toEqual({});
    });

    it.each([
        {
            kind: 'connect-vst3-aux-return',
            sourceTrackId: 'keys',
            busId: 'return',
            source: { deviceId: 'instrument', instanceId: 'loaded-vst3', layoutWitness: '57', portName: 'Mono Return' },
        },
        { kind: 'disconnect-vst3-aux-return' },
    ] satisfies AudioGraphCommand[])('refuses offline command %s for VST3 auxiliary returns', async (command) => {
        const master = { connect: vi.fn(), disconnect: vi.fn() } as unknown as AudioNode;
        const context = {
            createGain: () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }),
            createStereoPanner: () => ({ pan: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() }),
        } as unknown as OfflineAudioContext;
        const offline = createWebAudioOfflineBackend({ context, masterNode: master });

        const result = await offline.apply({ schemaVersion: 1, commands: [command] });
        expect(result).toMatchObject({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: expect.stringContaining('VST3 auxiliary returns require native desktop playback'),
        });
        offline.dispose();
    });

    it('refuses audio export when an active VST3 auxiliary return is present', () => {
        seedVst3Project(true);
        expect(() => refuseUnsupportedClapAuxReturn(trackStore.value)).toThrow(
            'Audio export cannot include the VST3 auxiliary return on Return Bus. Disconnect it in that Bus input before exporting.'
        );
    });
});
