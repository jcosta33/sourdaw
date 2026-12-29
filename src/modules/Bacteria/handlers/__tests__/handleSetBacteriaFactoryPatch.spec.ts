import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type BacteriaFactoryPatchAction } from '../../events/bacteriaAppActions';
import { handleSetBacteriaFactoryPatch } from '../handleSetBacteriaFactoryPatch';

const mocks = vi.hoisted(() => ({
    applyDevicePatchState: vi.fn(() => true),
    captureDevicePatchCommitValidation: vi.fn(() => ({
        start: vi.fn(),
        validation: { release: vi.fn() },
    })),
    matchesDevicePatchState: vi.fn(() => true),
    readBacteriaFactoryPatchTarget: vi.fn(),
}));

vi.mock('#/modules/Arrangement/useCases', () => ({
    applyDevicePatchState: mocks.applyDevicePatchState,
    captureDevicePatchCommitValidation: mocks.captureDevicePatchCommitValidation,
    matchesDevicePatchState: mocks.matchesDevicePatchState,
}));
vi.mock('#/modules/CrdtDocument/useCases', () => ({
    captureProjectIdentity: () => 'project-identity',
}));
vi.mock('#/modules/Project/stores', () => ({
    projectTransitionEpoch: { captureEditAuthority: () => ({ isCurrent: () => true }) },
}));
vi.mock('../../useCases/bacteriaParamBridge/readBacteriaFactoryPatchTarget', () => ({
    readBacteriaFactoryPatchTarget: mocks.readBacteriaFactoryPatchTarget,
}));
vi.mock('../../useCases/bacteriaParamBridge/reconcileBacteriaFactoryPatch', () => ({
    reconcileBacteriaFactoryPatch: vi.fn(),
}));

const parameters = { mix: 0.25, bandCount: 1 };

function capture(deviceStateDataKeys?: readonly string[]): BacteriaFactoryPatchAction['payload'] {
    const payload: BacteriaFactoryPatchAction['payload'] = {
        trackId: 'track-1',
        deviceId: 'bacteria-1',
        deviceIds: ['bacteria-1'],
        label: 'Load Bitcrush Cascade',
        before: { name: 'Init', deviceState: null, parameterValues: parameters },
        after: { name: 'Bitcrush Cascade', deviceState: null, parameterValues: parameters },
    };
    if (deviceStateDataKeys === undefined) {
        return payload;
    }
    return { ...payload, deviceStateDataKeys };
}

function actionOf(payload: BacteriaFactoryPatchAction['payload']): BacteriaFactoryPatchAction {
    return { type: 'setBacteriaFactoryPatch', payload };
}

beforeEach(() => {
    vi.clearAllMocks();
    mocks.matchesDevicePatchState.mockReturnValue(true);
    mocks.captureDevicePatchCommitValidation.mockReturnValue({
        start: vi.fn(),
        validation: { release: vi.fn() },
    });
    mocks.readBacteriaFactoryPatchTarget.mockReturnValue({
        trackId: 'track-1',
        deviceIds: ['bacteria-1'],
        state: { deviceState: null, parameterValues: parameters },
    });
});

describe('handleSetBacteriaFactoryPatch', () => {
    it('rejects replay against an unsupported live or planned envelope', () => {
        const action = actionOf(capture());
        mocks.readBacteriaFactoryPatchTarget.mockReturnValue({
            trackId: 'track-1',
            deviceIds: ['bacteria-1'],
            state: { deviceState: { version: 2, data: { futureKey: 'keep' } }, parameterValues: parameters },
        });

        expect(handleSetBacteriaFactoryPatch.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(false);
        expect(mocks.applyDevicePatchState).not.toHaveBeenCalled();
        expect(mocks.captureDevicePatchCommitValidation).not.toHaveBeenCalled();
    });

    it('validates a legacy six-key capture with the owner default deviceState scope', () => {
        const action = actionOf(capture());
        expect(Object.keys(action.payload)).toHaveLength(6);

        expect(handleSetBacteriaFactoryPatch.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(true);
        expect(mocks.matchesDevicePatchState).toHaveBeenCalledWith(null, null, ['modAssignments']);
        expect(mocks.captureDevicePatchCommitValidation).toHaveBeenCalledWith(
            expect.objectContaining({
                trackId: 'track-1',
                deviceId: 'bacteria-1',
                deviceStateDataKeys: ['modAssignments'],
                requireCurrentProjection: true,
            })
        );
    });

    it('validates a seven-key capture with its recorded owner scope', () => {
        const action = actionOf(capture(['modAssignments']));

        expect(handleSetBacteriaFactoryPatch.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(true);
        expect(mocks.matchesDevicePatchState).toHaveBeenCalledWith(null, null, ['modAssignments']);
        expect(mocks.captureDevicePatchCommitValidation).toHaveBeenCalledWith(
            expect.objectContaining({ deviceStateDataKeys: ['modAssignments'] })
        );
    });

    it('refuses a capture whose recorded scope is not the owner-owned field list', () => {
        const action = actionOf(capture(['snapshots']));

        expect(handleSetBacteriaFactoryPatch.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(false);
        expect(mocks.matchesDevicePatchState).not.toHaveBeenCalled();
        expect(mocks.captureDevicePatchCommitValidation).not.toHaveBeenCalled();
    });
});
