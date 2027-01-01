import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { undoNavigationStore } from '#/modules/Command/stores';
import { executeAppActionBatch } from '#/modules/Command/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { getGlutenState, glutenStore, setGlutenParam } from '../../../stores/glutenStore';
import { glutenPreviewLedger } from '../glutenParamPreviewLedger';
import { bridgeDeps, paramBatcher } from '../helpers';
import { raiseGlutenStageTwo } from '../raiseGlutenStageTwo';
import { setGlutenParamWithAudio } from '../setGlutenParamWithAudio';

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeAppActionBatch: vi.fn(),
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

const DEVICE_ID = 'gluten-raise';
const executeBatch = vi.mocked(executeAppActionBatch);

function stage(): { blendTopology: string; blendAmount: number } {
    const { blendTopology, blendAmount } = getGlutenState(DEVICE_ID).patch;
    return { blendTopology, blendAmount };
}

describe('raiseGlutenStageTwo', () => {
    const updateDeviceParam = vi.fn();
    let frames: FrameRequestCallback[] = [];

    beforeEach(() => {
        glutenStore.set({});
        setGlutenParam(DEVICE_ID, 'blendTopology', 'fet');
        setGlutenParam(DEVICE_ID, 'blendAmount', 0);
        executeBatch.mockReset();
        vi.mocked(notifyUser).mockClear();
        updateDeviceParam.mockClear();
        frames = [];
        vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => frames.push(frame));
        vi.stubGlobal('cancelAnimationFrame', (id: number) => {
            frames[id - 1] = () => {};
        });
        vi.spyOn(bridgeDeps, 'resolveEligibleDeviceWriteTarget').mockReturnValue({
            status: 'eligible',
            trackId: 'track',
            deviceId: DEVICE_ID,
        });
        vi.spyOn(bridgeDeps, 'updateDeviceParam').mockImplementation(updateDeviceParam);
    });

    afterEach(() => {
        paramBatcher.cancelAll();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    function expectNothingRaised(): void {
        expect(stage()).toEqual({ blendTopology: 'fet', blendAmount: 0 });
        expect(updateDeviceParam).not.toHaveBeenCalled();
    }

    it('puts the panel back and says so when the write is refused', async () => {
        executeBatch.mockResolvedValue({ status: 'conflicted', reason: 'The device moved', actions: [] });

        await raiseGlutenStageTwo(DEVICE_ID, 'diode');

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith('Could not set the second stage.', 'error');
        expectNothingRaised();
    });

    it('puts the panel back and says so when the write throws', async () => {
        executeBatch.mockRejectedValue(new Error('Write failed'));

        await raiseGlutenStageTwo(DEVICE_ID, 'diode');

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith('Could not set the second stage.', 'error');
        expectNothingRaised();
    });

    it('writes nothing for a device that cannot be written to', async () => {
        vi.mocked(bridgeDeps.resolveEligibleDeviceWriteTarget).mockReturnValue({ status: 'ineligible' });

        await raiseGlutenStageTwo(DEVICE_ID, 'diode');

        expect(executeBatch).not.toHaveBeenCalled();
        expect(stage()).toEqual({ blendTopology: 'fet', blendAmount: 0 });
    });

    it('drops a preview of the same values that is still waiting for its frame', async () => {
        executeBatch.mockResolvedValue({ status: 'no-op', actions: [] });
        setGlutenParamWithAudio(DEVICE_ID, 'blendTopology', 'vca', true);
        setGlutenParamWithAudio(DEVICE_ID, 'blendAmount', 0.3, true);

        await raiseGlutenStageTwo(DEVICE_ID, 'diode');
        for (const frame of frames) {
            frame(0);
        }

        expect(updateDeviceParam).not.toHaveBeenCalled();
        expect(stage()).toEqual({ blendTopology: 'diode', blendAmount: 1 });
    });

    it('keeps another parameter’s live preview, frame and settlement while raising a stage', async () => {
        executeBatch.mockResolvedValue({ status: 'no-op', actions: [] });
        vi.spyOn(undoNavigationStore, 'value', 'get').mockReturnValue({ active: 1, revision: 0 });
        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -30, true);
        const moves = glutenPreviewLedger.movesForCommit(DEVICE_ID, 'threshold', []);
        glutenPreviewLedger.holdCommitMoves(DEVICE_ID, 'threshold', moves);
        glutenPreviewLedger.settleCommit(DEVICE_ID, 'threshold', moves);

        await raiseGlutenStageTwo(DEVICE_ID, 'diode');

        expect(glutenPreviewLedger.isGlutenParamPreviewLive(DEVICE_ID, 'threshold')).toBe(true);
        expect(glutenPreviewLedger.hasCommitHolder(DEVICE_ID, 'threshold')).toBe(true);
        expect(glutenPreviewLedger.pendingSettlementCount()).toBe(1);
        expect(paramBatcher.pendingSize).toBe(1);
        expect(stage()).toEqual({ blendTopology: 'diode', blendAmount: 1 });
        glutenPreviewLedger.clearDevice(DEVICE_ID);
    });
});
