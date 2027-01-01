import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';

import { resolveEligibleDeviceWriteTarget, type TrackStoreState } from '#/modules/Arrangement/stores';
import { type getTrackStoreState, persistDevicePatch } from '#/modules/Arrangement/useCases';
import { updateDevicePatch } from '#/modules/AudioEngine/useCases';
import { executeUserAppActionBatch } from '#/modules/Command/useCases';

import { getProofState, proofStore } from '../../../stores/proofStore';
import { bridges, type ProofAudioBridge } from '../helpers';
import { proofParamCommit } from '../proofParamCommit';
import { proofPatchProjection } from '../reconcileProofPatch';
import { reorderChain } from '../reorderChain';

const readTrackState = vi.hoisted(() => vi.fn<() => TrackStoreState | null>(() => null));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    captureDevicePatchCommitValidation: () => ({ matchesCommittedParameters: () => true }),
    getTrackStoreState: readTrackState,
    persistDevicePatch: vi.fn(),
}));

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    resolveEligibleDeviceWriteTarget: vi.fn(),
    trackStore: {
        get value() {
            return readTrackState();
        },
        subscribe: vi.fn(() => () => undefined),
    },
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    updateDeviceParam: vi.fn(),
    updateDevicePatch: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppActionBatch: vi.fn(),
}));

type MockedProofBridge = {
    [K in keyof ProofAudioBridge]: Mock<ProofAudioBridge[K]>;
};

function makeBridge(): MockedProofBridge {
    return {
        reorderModules: vi.fn<ProofAudioBridge['reorderModules']>(),
        resetIntegrated: vi.fn<ProofAudioBridge['resetIntegrated']>(),
    };
}

function makeTrackState(deviceId: string): NonNullable<ReturnType<typeof getTrackStoreState>> {
    return {
        tracks: [
            {
                id: 'track-1',
                name: 'Master',
                kind: 'audio',
                muted: false,
                soloed: false,
                armed: false,
                gain: 1,
                pan: 0,
                color: '#ffffff',
                clips: [],
                devices: [{ id: deviceId, name: 'Proof', type: 'proof', bypassed: false, parameterValues: {} }],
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
                activeAlternativeId: 'track-1-alt-default',
                alternatives: [{ id: 'track-1-alt-default', name: 'Alternative 1', clips: [] }],
                vcaGroupId: null,
                midiOutputTrackId: null,
                followChordTrack: false,
            },
        ],
        selectedTrackId: 'track-1',
        ghostClips: [],
    };
}

describe('reorderChain', () => {
    beforeEach(() => {
        proofPatchProjection.reset();
        proofParamCommit.reset();
        bridges.clear();
        proofStore.set({});
        vi.clearAllMocks();
        readTrackState.mockReturnValue(makeTrackState('dev-1'));
        vi.mocked(resolveEligibleDeviceWriteTarget).mockImplementation((deviceId) => ({
            status: 'eligible',
            trackId: 'track-1',
            deviceId,
        }));
        vi.mocked(executeUserAppActionBatch).mockImplementation(async (actions, options) => {
            options?.onCommitted?.(actions);
        });
    });

    it('commits the stored chain order through an undoable batch and sends it to both carriers', async () => {
        const bridge = makeBridge();
        bridges.set('dev-1', bridge);

        reorderChain({ deviceId: 'dev-1', order: [2, 0, 1, 4, 3] });
        await proofParamCommit.settlement('dev-1')?.done;

        expect(getProofState('dev-1').patch.chainOrder).toEqual([2, 0, 1, 4, 3]);
        expect(executeUserAppActionBatch).toHaveBeenCalledExactlyOnceWith(
            [
                expect.objectContaining({ payload: expect.objectContaining({ paramId: 'chain_order_0', value: 2 }) }),
                expect.objectContaining({ payload: expect.objectContaining({ paramId: 'chain_order_1', value: 0 }) }),
                expect.objectContaining({ payload: expect.objectContaining({ paramId: 'chain_order_2', value: 1 }) }),
                expect.objectContaining({ payload: expect.objectContaining({ paramId: 'chain_order_3', value: 4 }) }),
                expect.objectContaining({ payload: expect.objectContaining({ paramId: 'chain_order_4', value: 3 }) }),
            ],
            expect.objectContaining({ groupLabel: 'Reorder Proof signal chain' })
        );
        expect(persistDevicePatch).not.toHaveBeenCalled();
        expect(bridge.reorderModules).toHaveBeenCalledWith([2, 0, 1, 4, 3]);
        expect(updateDevicePatch).toHaveBeenCalledWith('track-1', 'dev-1', {
            chain_order_0: 2,
            chain_order_1: 0,
            chain_order_2: 1,
            chain_order_3: 4,
            chain_order_4: 3,
        });
    });

    it('sends the order to the device even when no bridge is registered', async () => {
        readTrackState.mockReturnValue(makeTrackState('no-bridge'));

        reorderChain({ deviceId: 'no-bridge', order: [4, 3, 2, 1, 0] });
        await proofParamCommit.settlement('no-bridge')?.done;

        expect(getProofState('no-bridge').patch.chainOrder).toEqual([4, 3, 2, 1, 0]);
        expect(executeUserAppActionBatch).toHaveBeenCalledTimes(1);
        expect(persistDevicePatch).not.toHaveBeenCalled();
        expect(updateDevicePatch).toHaveBeenCalledWith('track-1', 'no-bridge', {
            chain_order_0: 4,
            chain_order_1: 3,
            chain_order_2: 2,
            chain_order_3: 1,
            chain_order_4: 0,
        });
    });
});
