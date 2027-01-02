import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    warn: vi.fn(),
    isCrumbsNativeAvailable: vi.fn(() => true),
    setCrumbsParam: vi.fn(async () => undefined),
    isCrumbsParamPreviewing: vi.fn(() => false),
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { warn: mocks.warn },
}));

vi.mock('../../repositories/crumbsBridge/isCrumbsNativeAvailable', () => ({
    isCrumbsNativeAvailable: mocks.isCrumbsNativeAvailable,
}));

vi.mock('../../repositories/crumbsBridge/setCrumbsParam', () => ({
    setCrumbsParam: mocks.setCrumbsParam,
}));

vi.mock('../../stores/crumbsStore', () => ({
    isCrumbsParamPreviewing: mocks.isCrumbsParamPreviewing,
}));

import { writeNativeCrumbsParam } from '../writeNativeCrumbsParam';

describe('writeNativeCrumbsParam', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.isCrumbsNativeAvailable.mockReturnValue(true);
        mocks.isCrumbsParamPreviewing.mockReturnValue(false);
        mocks.setCrumbsParam.mockResolvedValue(undefined);
    });

    it('forwards persisted parameter writes to the native Crumbs bridge when available', () => {
        writeNativeCrumbsParam({ deviceId: 'crumbs-1', paramId: 'masterGain', value: 0.75 });

        expect(mocks.isCrumbsParamPreviewing).toHaveBeenCalledExactlyOnceWith('crumbs-1', 'masterGain');
        expect(mocks.setCrumbsParam).toHaveBeenCalledExactlyOnceWith('crumbs-1', 'masterGain', 0.75);
    });

    it('is a no-op when native Crumbs is unavailable', () => {
        mocks.isCrumbsNativeAvailable.mockReturnValue(false);

        writeNativeCrumbsParam({ deviceId: 'crumbs-1', paramId: 'masterGain', value: 0.75 });

        expect(mocks.isCrumbsParamPreviewing).not.toHaveBeenCalled();
        expect(mocks.setCrumbsParam).not.toHaveBeenCalled();
    });

    it('ignores unknown and non-persisted parameter ids', () => {
        writeNativeCrumbsParam({ deviceId: 'crumbs-1', paramId: 'filterType', value: 1 });
        writeNativeCrumbsParam({ deviceId: 'crumbs-1', paramId: 'bogus', value: 0.5 });

        expect(mocks.isCrumbsParamPreviewing).not.toHaveBeenCalled();
        expect(mocks.setCrumbsParam).not.toHaveBeenCalled();
    });

    it('skips forwarding while the parameter is actively previewing', () => {
        mocks.isCrumbsParamPreviewing.mockReturnValue(true);

        writeNativeCrumbsParam({ deviceId: 'crumbs-1', paramId: 'filterCutoff', value: 1200 });

        expect(mocks.isCrumbsParamPreviewing).toHaveBeenCalledExactlyOnceWith('crumbs-1', 'filterCutoff');
        expect(mocks.setCrumbsParam).not.toHaveBeenCalled();
    });

    it('logs a warning instead of throwing when native forwarding rejects', async () => {
        mocks.setCrumbsParam.mockRejectedValueOnce(new Error('ipc failed'));

        writeNativeCrumbsParam({ deviceId: 'crumbs-1', paramId: 'masterGain', value: 0.75 });

        await vi.waitFor(() => {
            expect(mocks.warn).toHaveBeenCalledOnce();
        });
    });
});
