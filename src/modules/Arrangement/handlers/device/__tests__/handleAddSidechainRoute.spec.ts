import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';

import { handleAddSidechainRoute } from '../handleAddSidechainRoute';

const mocks = vi.hoisted(() => ({
    addSidechainRouteSnapshot: vi.fn(),
    getTrackStoreState: vi.fn(),
}));

vi.mock('#/modules/Routing/useCases', () => ({
    addSidechainRouteSnapshot: mocks.addSidechainRouteSnapshot,
    readSidechainRouteSnapshot: vi.fn(),
}));

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

const supportedDevice = {
    id: 'sidechain-device',
    type: 'builtin-sidechain-compressor',
};

describe('handleAddSidechainRoute', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 'target', devices: [supportedDevice], clips: [] }],
        });
    });

    it('mints one stable route identity and captures the complete inverse snapshot', () => {
        const action: Extract<AppAction, { type: 'addSidechainRoute' }> = {
            type: 'addSidechainRoute',
            payload: { sourceTrackId: 'source', targetTrackId: 'target' },
        };

        const firstDescription = handleAddSidechainRoute.describe(action);
        const secondDescription = handleAddSidechainRoute.describe(action);

        expect(action.payload.routeId?.startsWith('sidechain-')).toBe(true);
        expect(action.payload).toEqual({
            sourceTrackId: 'source',
            targetTrackId: 'target',
            routeId: action.payload.routeId,
            targetDeviceId: 'sidechain-device',
            targetParameterId: 'threshold',
            gain: 1,
        });
        expect(secondDescription.inverseAction).toEqual(firstDescription.inverseAction);
        expect(firstDescription.inverseAction).toEqual({
            type: 'removeSidechainRoute',
            payload: action.payload,
        });
    });

    it('preserves the canonical absent-target no-op while materializing command arguments', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 'target', devices: [], clips: [] }],
        });
        const action: Extract<AppAction, { type: 'addSidechainRoute' }> = {
            type: 'addSidechainRoute',
            payload: { sourceTrackId: 'source', targetTrackId: 'target', routeId: 'route-1' },
        };

        expect(() => handleAddSidechainRoute.materializeCommandArguments?.(action)).not.toThrow();
        expect(handleAddSidechainRoute.isNoop?.(action)).toBe(true);
        expect(action.payload).toEqual({
            sourceTrackId: 'source',
            targetTrackId: 'target',
            routeId: 'route-1',
        });
    });

    it('accepts only the exact supported device type', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 'target', devices: [{ id: 'lookalike', type: 'my-sidechain-helper' }], clips: [] }],
        });

        const result = handleAddSidechainRoute.execute({
            type: 'addSidechainRoute',
            payload: { sourceTrackId: 'source', targetTrackId: 'target' },
        });

        expect(result).toEqual({ status: 'no-write' });
        expect(mocks.addSidechainRouteSnapshot).not.toHaveBeenCalled();
    });

    it('reports ambiguous supported-device ownership as a conflict', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 'target',
                    devices: [supportedDevice, { id: 'second-sidechain-device', type: 'builtin-sidechain-compressor' }],
                    clips: [],
                },
            ],
        });

        const result = handleAddSidechainRoute.execute({
            type: 'addSidechainRoute',
            payload: { sourceTrackId: 'source', targetTrackId: 'target' },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.addSidechainRouteSnapshot).not.toHaveBeenCalled();
    });

    it('forwards explicit status and deferred runtime effects from Routing', () => {
        const afterCommit = vi.fn();
        const afterAmbiguousCommit = vi.fn();
        mocks.addSidechainRouteSnapshot.mockReturnValue({
            status: 'written',
            afterCommit,
            afterAmbiguousCommit,
        });
        const action: Extract<AppAction, { type: 'addSidechainRoute' }> = {
            type: 'addSidechainRoute',
            payload: { sourceTrackId: 'source', targetTrackId: 'target' },
        };

        const result = handleAddSidechainRoute.execute(action);

        expect(mocks.addSidechainRouteSnapshot).toHaveBeenCalledWith({
            id: action.payload.routeId,
            sourceTrackId: 'source',
            targetTrackId: 'target',
            targetDeviceId: 'sidechain-device',
            targetParameterId: 'threshold',
            gain: 1,
        });
        expect(result).toEqual({ status: 'written', afterCommit, afterAmbiguousCommit });
    });

    it('declares conflict reporting', () => {
        expect(handleAddSidechainRoute.canReportConflict).toBe(true);
    });

    it('reports conflict when target track is missing for an explicit-device route and no-write otherwise', () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [] });
        const guardedAction: Extract<AppAction, { type: 'addSidechainRoute' }> = {
            type: 'addSidechainRoute',
            payload: {
                sourceTrackId: 'source',
                targetTrackId: 'deleted-target',
                routeId: 'route-guarded',
                targetDeviceId: 'sidechain-device',
                targetParameterId: 'threshold',
                gain: 0.75,
            },
        };
        const unguardedAction: Extract<AppAction, { type: 'addSidechainRoute' }> = {
            type: 'addSidechainRoute',
            payload: {
                sourceTrackId: 'source',
                targetTrackId: 'deleted-target',
            },
        };

        expect(handleAddSidechainRoute.isNoop?.(guardedAction)).toBe(false);
        expect(() => handleAddSidechainRoute.materializeCommandArguments?.(guardedAction)).not.toThrow();
        expect(handleAddSidechainRoute.execute(guardedAction)).toEqual({ status: 'conflict' });
        expect(handleAddSidechainRoute.isNoop?.(unguardedAction)).toBe(true);
        expect(handleAddSidechainRoute.execute(unguardedAction)).toEqual({ status: 'no-write' });
        expect(mocks.addSidechainRouteSnapshot).not.toHaveBeenCalled();
    });

    it('rejects empty/whitespace snapshot fields and non-finite gain in guards and resolveRoute', () => {
        const emptyDevice: Extract<AppAction, { type: 'addSidechainRoute' }> = {
            type: 'addSidechainRoute',
            payload: {
                sourceTrackId: 'source',
                targetTrackId: 'target',
                routeId: 'route-1',
                targetDeviceId: '',
                targetParameterId: 'threshold',
                gain: 0.5,
            },
        };
        const badGain: Extract<AppAction, { type: 'addSidechainRoute' }> = {
            type: 'addSidechainRoute',
            payload: {
                sourceTrackId: 'source',
                targetTrackId: 'target',
                routeId: 'route-1',
                targetDeviceId: 'sidechain-device',
                targetParameterId: 'threshold',
                gain: Number.NaN,
            },
        };
        const blankRouteId: Extract<AppAction, { type: 'addSidechainRoute' }> = {
            type: 'addSidechainRoute',
            payload: {
                sourceTrackId: 'source',
                targetTrackId: 'target',
                routeId: '   ',
                targetDeviceId: 'sidechain-device',
                targetParameterId: 'threshold',
                gain: 0.5,
            },
        };

        expect(handleAddSidechainRoute.canReapplyAfterDivergence?.(emptyDevice)).toBe(false);
        expect(() => handleAddSidechainRoute.materializeCommandArguments?.(emptyDevice)).toThrow(
            'Sidechain route arguments conflict with current project state'
        );
        expect(handleAddSidechainRoute.execute(emptyDevice)).toEqual({ status: 'conflict' });
        for (const bad of [badGain, blankRouteId]) {
            expect(handleAddSidechainRoute.canReapplyAfterDivergence?.(bad)).toBe(false);
            expect(handleAddSidechainRoute.validate?.(bad, { actions: [bad], actionIndex: 0 })).toBe(false);
            expect(() => handleAddSidechainRoute.materializeCommandArguments?.(bad)).toThrow(
                'Sidechain route arguments conflict with current project state'
            );
            expect(handleAddSidechainRoute.execute(bad)).toEqual({ status: 'conflict' });
        }
        expect(mocks.addSidechainRouteSnapshot).not.toHaveBeenCalled();
    });

    it('resolves, describes, and validates VST3 detector routes while rejecting mixed or empty-port payloads', () => {
        const vst3Detector = {
            pluginId: 'harness-fx-vst3',
            descriptorId: '5D0AF0E54A7C4F1B9C3E2B617E0DF4B5',
            sourceChannel: 'right' as const,
            portName: 'Key B',
        };
        const addAction: Extract<AppAction, { type: 'addSidechainRoute' }> = {
            type: 'addSidechainRoute',
            payload: {
                sourceTrackId: 'source',
                targetTrackId: 'target',
                targetDeviceId: 'vst3-device',
                vst3Detector,
            },
        };

        const description = handleAddSidechainRoute.describe(addAction);
        expect(description.label).toBe('Add VST3 detector route');
        expect(addAction.payload.routeId?.startsWith('sidechain-')).toBe(true);
        expect(description.inverseAction).toEqual({
            type: 'removeSidechainRoute',
            payload: {
                routeId: addAction.payload.routeId,
                sourceTrackId: 'source',
                targetTrackId: 'target',
                targetDeviceId: 'vst3-device',
                vst3Detector,
            },
        });
        expect(handleAddSidechainRoute.validate?.(addAction, { actions: [addAction], actionIndex: 0 })).toBe(true);

        mocks.addSidechainRouteSnapshot.mockReturnValue({ status: 'written' });
        expect(handleAddSidechainRoute.execute(addAction)).toEqual({ status: 'written' });
        expect(mocks.addSidechainRouteSnapshot).toHaveBeenCalledWith({
            id: addAction.payload.routeId,
            sourceTrackId: 'source',
            targetTrackId: 'target',
            targetDeviceId: 'vst3-device',
            vst3Detector,
        });

        const emptyPort: Extract<AppAction, { type: 'addSidechainRoute' }> = {
            ...addAction,
            payload: { ...addAction.payload, vst3Detector: { ...vst3Detector, portName: '' } },
        };
        expect(handleAddSidechainRoute.validate?.(emptyPort, { actions: [emptyPort], actionIndex: 0 })).toBe(false);
        expect(handleAddSidechainRoute.execute(emptyPort)).toEqual({ status: 'conflict' });

        const mixed: Extract<AppAction, { type: 'addSidechainRoute' }> = {
            ...addAction,
            payload: {
                ...addAction.payload,
                clapDetector: {
                    pluginId: 'harness-fx-clap',
                    descriptorId: 'com.sourdaw.harness-fx.detector',
                    sourceChannel: 'right',
                    portId: 47,
                },
            },
        };
        expect(handleAddSidechainRoute.validate?.(mixed, { actions: [mixed], actionIndex: 0 })).toBe(false);
        expect(handleAddSidechainRoute.execute(mixed)).toEqual({ status: 'conflict' });
    });
});
