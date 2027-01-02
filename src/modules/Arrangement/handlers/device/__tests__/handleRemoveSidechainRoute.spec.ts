import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';

import { handleRemoveSidechainRoute } from '../handleRemoveSidechainRoute';

const mocks = vi.hoisted(() => ({
    getSidechainRoutesForTrack: vi.fn(),
    removeSidechainRouteSnapshot: vi.fn(),
    applySoloLogic: vi.fn(),
}));

vi.mock('#/modules/Routing/useCases', () => ({
    getSidechainRoutesForTrack: mocks.getSidechainRoutesForTrack,
    removeSidechainRouteSnapshot: mocks.removeSidechainRouteSnapshot,
}));

vi.mock('../../../useCases/toggleTrackState/applySoloLogic', () => ({
    applySoloLogic: mocks.applySoloLogic,
}));

const route = {
    id: 'route-1',
    sourceTrackId: 'source',
    targetTrackId: 'target',
    targetDeviceId: 'sidechain-device',
    targetParameterId: 'threshold',
    gain: 0.75,
    tap: 'pre-fader' as const,
};

describe('handleRemoveSidechainRoute', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getSidechainRoutesForTrack.mockReturnValue([route]);
    });

    it('captures the exact removed route for deterministic undo and replay', () => {
        const action: Extract<AppAction, { type: 'removeSidechainRoute' }> = {
            type: 'removeSidechainRoute',
            payload: { sourceTrackId: 'source', targetTrackId: 'target' },
        };

        const description = handleRemoveSidechainRoute.describe(action);

        expect(action.payload).toEqual({
            sourceTrackId: 'source',
            targetTrackId: 'target',
            routeId: 'route-1',
            targetDeviceId: 'sidechain-device',
            targetParameterId: 'threshold',
            gain: 0.75,
            tap: 'pre-fader',
        });
        expect(description.inverseAction).toEqual({
            type: 'addSidechainRoute',
            payload: action.payload,
        });
    });

    it('materializes the exact route snapshot before command serialization', () => {
        const action: Extract<AppAction, { type: 'removeSidechainRoute' }> = {
            type: 'removeSidechainRoute',
            payload: { sourceTrackId: 'source', targetTrackId: 'target' },
        };

        expect(() => handleRemoveSidechainRoute.materializeCommandArguments?.(action)).not.toThrow();
        expect(action.payload).toEqual({
            sourceTrackId: 'source',
            targetTrackId: 'target',
            routeId: 'route-1',
            targetDeviceId: 'sidechain-device',
            targetParameterId: 'threshold',
            gain: 0.75,
            tap: 'pre-fader',
        });
    });

    it('preserves an absent endpoint as an immutable command no-op', () => {
        mocks.getSidechainRoutesForTrack.mockReturnValue([]);
        const action: Extract<AppAction, { type: 'removeSidechainRoute' }> = {
            type: 'removeSidechainRoute',
            payload: { sourceTrackId: 'source', targetTrackId: 'target' },
        };

        expect(() => handleRemoveSidechainRoute.materializeCommandArguments?.(action)).not.toThrow();
        expect(handleRemoveSidechainRoute.isNoop?.(action)).toBe(true);
        expect(action.payload).toEqual({ sourceTrackId: 'source', targetTrackId: 'target' });
    });

    it('reports ambiguous endpoint matches as a conflict', () => {
        mocks.getSidechainRoutesForTrack.mockReturnValue([
            route,
            { ...route, id: 'route-2', targetDeviceId: 'other-device' },
        ]);

        const result = handleRemoveSidechainRoute.execute({
            type: 'removeSidechainRoute',
            payload: { sourceTrackId: 'source', targetTrackId: 'target' },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.removeSidechainRouteSnapshot).not.toHaveBeenCalled();
    });

    it('treats a missing endpoint route as a no-write', () => {
        mocks.getSidechainRoutesForTrack.mockReturnValue([]);

        const result = handleRemoveSidechainRoute.execute({
            type: 'removeSidechainRoute',
            payload: { sourceTrackId: 'source', targetTrackId: 'target' },
        });

        expect(result).toEqual({ status: 'no-write' });
        expect(mocks.removeSidechainRouteSnapshot).not.toHaveBeenCalled();
    });

    it('forwards the exact snapshot and deferred runtime effects plus solo reconciliation from Routing', async () => {
        const afterCommit = vi.fn();
        const afterAmbiguousCommit = vi.fn();
        mocks.removeSidechainRouteSnapshot.mockReturnValue({
            status: 'written',
            afterCommit,
            afterAmbiguousCommit,
        });

        const result = await handleRemoveSidechainRoute.execute({
            type: 'removeSidechainRoute',
            payload: { sourceTrackId: 'source', targetTrackId: 'target' },
        });

        expect(mocks.removeSidechainRouteSnapshot).toHaveBeenCalledWith(route);
        if (!result || result.status !== 'written') {
            throw new Error('Expected written result');
        }
        expect(result.status).toBe('written');
        await result.afterCommit?.();
        expect(afterCommit).toHaveBeenCalledOnce();
        expect(mocks.applySoloLogic).toHaveBeenCalledTimes(1);

        await result.afterAmbiguousCommit?.();
        expect(afterAmbiguousCommit).toHaveBeenCalledOnce();
        expect(mocks.applySoloLogic).toHaveBeenCalledTimes(2);
    });

    it('declares conflict reporting', () => {
        expect(handleRemoveSidechainRoute.canReportConflict).toBe(true);
    });

    it('certifies divergence reapplication only for trimmed non-empty ids and finite gain', () => {
        const valid: Extract<AppAction, { type: 'removeSidechainRoute' }> = {
            type: 'removeSidechainRoute',
            payload: {
                sourceTrackId: 'source',
                targetTrackId: 'target',
                routeId: 'route-1',
                targetDeviceId: 'sidechain-device',
                targetParameterId: 'threshold',
                gain: 0.75,
                tap: 'pre-fader',
            },
        };
        expect(handleRemoveSidechainRoute.canReapplyAfterDivergence?.(valid)).toBe(true);
        const invalidCases: Extract<AppAction, { type: 'removeSidechainRoute' }>[] = [
            { ...valid, payload: { ...valid.payload, sourceTrackId: '   ' } },
            { ...valid, payload: { ...valid.payload, targetTrackId: '' } },
            { ...valid, payload: { ...valid.payload, routeId: '  ' } },
            { ...valid, payload: { ...valid.payload, targetDeviceId: '' } },
            { ...valid, payload: { ...valid.payload, targetParameterId: ' ' } },
            { ...valid, payload: { ...valid.payload, gain: Number.NaN } },
            { ...valid, payload: { ...valid.payload, gain: Number.POSITIVE_INFINITY } },
            { ...valid, payload: { ...valid.payload, tap: 'bogus' as never } },
        ];
        for (const bad of invalidCases) {
            expect(handleRemoveSidechainRoute.canReapplyAfterDivergence?.(bad)).toBe(false);
            expect(handleRemoveSidechainRoute.validate?.(bad, { actions: [bad], actionIndex: 0 })).toBe(false);
            expect(() => handleRemoveSidechainRoute.materializeCommandArguments?.(bad)).toThrow(
                'Sidechain route arguments conflict with current project state'
            );
            expect(handleRemoveSidechainRoute.execute(bad)).toEqual({ status: 'conflict' });
        }
        expect(mocks.removeSidechainRouteSnapshot).not.toHaveBeenCalled();
    });

    it('resolves, describes, and validates VST3 detector removals while rejecting mixed or empty-port payloads', () => {
        const vst3Detector = {
            pluginId: 'harness-fx-vst3',
            descriptorId: '5D0AF0E54A7C4F1B9C3E2B617E0DF4B5',
            sourceChannel: 'right' as const,
            portName: 'Key B',
        };
        const removeAction: Extract<AppAction, { type: 'removeSidechainRoute' }> = {
            type: 'removeSidechainRoute',
            payload: {
                routeId: 'vst3-route-1',
                sourceTrackId: 'source',
                targetTrackId: 'target',
                targetDeviceId: 'vst3-device',
                vst3Detector,
            },
        };

        const description = handleRemoveSidechainRoute.describe(removeAction);
        expect(description.label).toBe('Remove VST3 detector route');
        expect(description.inverseAction).toEqual({
            type: 'addSidechainRoute',
            payload: removeAction.payload,
        });
        const removeContext = { actions: [removeAction], actionIndex: 0 };
        expect(handleRemoveSidechainRoute.validate?.(removeAction, removeContext)).toBe(true);

        mocks.removeSidechainRouteSnapshot.mockReturnValue({ status: 'written' });
        expect(handleRemoveSidechainRoute.execute(removeAction)).toEqual({ status: 'written' });
        expect(mocks.removeSidechainRouteSnapshot).toHaveBeenCalledWith({
            id: 'vst3-route-1',
            sourceTrackId: 'source',
            targetTrackId: 'target',
            targetDeviceId: 'vst3-device',
            vst3Detector,
        });

        const emptyPort: Extract<AppAction, { type: 'removeSidechainRoute' }> = {
            ...removeAction,
            payload: { ...removeAction.payload, vst3Detector: { ...vst3Detector, portName: '' } },
        };
        expect(handleRemoveSidechainRoute.validate?.(emptyPort, { actions: [emptyPort], actionIndex: 0 })).toBe(false);
        expect(handleRemoveSidechainRoute.execute(emptyPort)).toEqual({ status: 'conflict' });

        const mixed: Extract<AppAction, { type: 'removeSidechainRoute' }> = {
            ...removeAction,
            payload: {
                ...removeAction.payload,
                clapDetector: {
                    pluginId: 'harness-fx-clap',
                    descriptorId: 'com.sourdaw.harness-fx.detector',
                    sourceChannel: 'right',
                    portId: 47,
                },
            },
        };
        expect(handleRemoveSidechainRoute.validate?.(mixed, { actions: [mixed], actionIndex: 0 })).toBe(false);
        expect(handleRemoveSidechainRoute.execute(mixed)).toEqual({ status: 'conflict' });
    });
});
