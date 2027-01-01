import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { handleRemoveDevice } from '../handleRemoveDevice';

const mocks = vi.hoisted(() => ({
    prepareRemoveDevice: vi.fn(),
    getTrackStoreState: vi.fn(),
    getDevicePatchOwnerIncarnation: vi.fn(),
}));

vi.mock('../../../useCases/device/prepareRemoveDevice', () => ({
    prepareRemoveDevice: mocks.prepareRemoveDevice,
}));

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

vi.mock('../../../useCases/device/getDevicePatchOwnerIncarnation', () => ({
    getDevicePatchOwnerIncarnation: mocks.getDevicePatchOwnerIncarnation,
}));

describe('handleRemoveDevice', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it.each([
        ['written', { status: 'written' }],
        ['missing', { status: 'no-write' }],
        ['conflict', { status: 'conflict' }],
    ] as const)('maps the %s outcome to the handler result', (outcome, expected) => {
        const action = { type: 'removeDevice', payload: { deviceId: 'd1' } } as const;
        const context = { actionIndex: 0, actions: [action] } satisfies HandlerValidationContext;
        mocks.prepareRemoveDevice.mockReturnValue(outcome);

        const result = handleRemoveDevice.execute(action, context);

        expect(mocks.prepareRemoveDevice).toHaveBeenCalledWith('d1', context);
        expect(result).toEqual(expected);
    });

    it('defers external unload until commit and preserves ambiguous-commit reconciliation', () => {
        const afterCommit = vi.fn();
        const afterAmbiguousCommit = vi.fn();
        mocks.prepareRemoveDevice.mockReturnValue({ outcome: 'written', afterCommit, afterAmbiguousCommit });

        const result = handleRemoveDevice.execute({
            type: 'removeDevice',
            payload: { deviceId: 'd1' },
        });

        expect(result).toEqual({ status: 'written', afterCommit, afterAmbiguousCommit });
    });

    it('provides a description', () => {
        const desc = handleRemoveDevice.describe({
            type: 'removeDevice',
            payload: { deviceId: 'd1' },
        });
        expect(desc.label).toBe('Remove device');
    });

    it('snapshots the exact device and chain index for undo', () => {
        const device = {
            id: 'd1',
            name: 'EQ',
            type: 'builtin-eq',
            bypassed: true,
            parameterValues: { frequency: 2400 },
        };
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', devices: [{ id: 'before' }, device, { id: 'after' }] }],
        });

        const desc = handleRemoveDevice.describe({ type: 'removeDevice', payload: { deviceId: 'd1' } });

        expect(desc.inverseAction).toEqual({
            type: 'restoreDevice',
            payload: {
                trackId: 't1',
                deviceSnapshot: device,
                deviceIndex: 1,
                expectedDeviceIds: ['before', 'after'],
            },
        });
    });

    describe('patch-owner tracking', () => {
        const owner = { trackObjectId: 'track-object', deviceObjectId: 'device-object' };

        function removalDescribedFor(type: string) {
            const device = { id: 'd1', name: type, type, bypassed: false, parameterValues: {} };
            mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', devices: [device] }] });
            mocks.getDevicePatchOwnerIncarnation.mockReturnValue(owner);
            return handleRemoveDevice.describe({ type: 'removeDevice', payload: { deviceId: 'd1' } }).inverseAction;
        }

        it('records the owner a Grinder removal retires', () => {
            const inverse = removalDescribedFor('grinder');

            expect(mocks.getDevicePatchOwnerIncarnation).toHaveBeenCalledExactlyOnceWith({
                trackId: 't1',
                deviceId: 'd1',
            });
            expect(inverse?.type === 'restoreDevice' && inverse.payload.removedOwner).toEqual(owner);
        });

        it('records no owner for a device whose history does not track one', () => {
            const inverse = removalDescribedFor('builtin-eq');

            expect(mocks.getDevicePatchOwnerIncarnation).not.toHaveBeenCalled();
            expect(inverse?.type === 'restoreDevice' && Object.hasOwn(inverse.payload, 'removedOwner')).toBe(false);
        });

        function persistedRemoval(type: string) {
            return {
                action: { type: 'removeDevice', payload: { deviceId: 'd1' } },
                inverseAction: {
                    type: 'restoreDevice',
                    payload: {
                        trackId: 't1',
                        deviceSnapshot: { id: 'd1', name: type, type, bypassed: false, parameterValues: {} },
                        deviceIndex: 0,
                        expectedDeviceIds: [],
                        expectedFrozen: false,
                        removedOwner: owner,
                    },
                },
                redoAction: {
                    type: 'removeDevice',
                    payload: {
                        deviceId: 'd1',
                        expectedTrackId: 't1',
                        expectedDeviceIds: ['d1'],
                        expectedFrozen: false,
                    },
                },
            } as const;
        }

        it('accepts a persisted Grinder removal that carries its retired owner', () => {
            expect(handleRemoveDevice.validateSessionEntry?.(persistedRemoval('grinder'))).toBe(true);
        });

        it('rejects a persisted removal that carries an owner for a device whose history does not track one', () => {
            expect(handleRemoveDevice.validateSessionEntry?.(persistedRemoval('builtin-eq'))).toBe(false);
        });
    });

    it('is undoable', () => {
        expect(handleRemoveDevice.undoable).toBe(true);
        expect(handleRemoveDevice.requiresAbortCompensation).toBe(false);
    });

    describe('freeze guard', () => {
        function chainWith(frozen: boolean) {
            return { tracks: [{ id: 't1', frozen, devices: [{ id: 'd1', type: 'builtin-eq' }] }] };
        }
        const planned = {
            type: 'removeDevice',
            payload: { deviceId: 'd1', expectedFrozen: false },
        } as const;

        it('conflicts without touching the chain when the track froze after planning', () => {
            mocks.getTrackStoreState.mockReturnValue(chainWith(true));

            expect(handleRemoveDevice.execute(planned, { actionIndex: 0, actions: [planned] })).toEqual({
                status: 'conflict',
            });
            expect(mocks.prepareRemoveDevice).not.toHaveBeenCalled();
        });

        it('conflicts a redo that replays the removal after the track froze', () => {
            mocks.getTrackStoreState.mockReturnValue(chainWith(false));
            mocks.prepareRemoveDevice.mockReturnValue('written');
            expect(handleRemoveDevice.execute(planned)).toEqual({ status: 'written' });
            mocks.getTrackStoreState.mockReturnValue(chainWith(true));
            mocks.prepareRemoveDevice.mockClear();

            expect(handleRemoveDevice.execute(planned)).toEqual({ status: 'conflict' });
            expect(mocks.prepareRemoveDevice).not.toHaveBeenCalled();
        });

        it('conflicts when the recorded frozen state differs from the live one in either direction', () => {
            mocks.getTrackStoreState.mockReturnValue(chainWith(false));
            const expectsFrozen = { type: 'removeDevice', payload: { deviceId: 'd1', expectedFrozen: true } } as const;

            expect(handleRemoveDevice.execute(expectsFrozen)).toEqual({ status: 'conflict' });
            expect(mocks.prepareRemoveDevice).not.toHaveBeenCalled();
        });

        it('rejects validation when the live freeze state differs from the planned one', () => {
            mocks.getTrackStoreState.mockReturnValue(chainWith(true));

            expect(handleRemoveDevice.validate?.(planned, { actionIndex: 0, actions: [planned] })).toBe(false);
        });

        describe('a device only an earlier batch member adds', () => {
            const addsDevice = {
                type: 'addDevice',
                payload: { trackId: 't1', deviceType: 'builtin-eq', deviceId: 'batch-device' },
            } as const;
            const removesIt = {
                type: 'removeDevice',
                payload: { deviceId: 'batch-device', expectedFrozen: false },
            } as const;
            const context = { actionIndex: 1, actions: [addsDevice, removesIt] } satisfies HandlerValidationContext;

            it('validates the stamped removal while the planned track is unfrozen', () => {
                mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', frozen: false, devices: [] }] });

                expect(handleRemoveDevice.validate?.(removesIt, context)).toBe(true);
            });

            it('rejects the stamped removal when the planned track is frozen', () => {
                mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', frozen: true, devices: [] }] });

                expect(handleRemoveDevice.validate?.(removesIt, context)).toBe(false);
            });
        });

        describe('a track and device only earlier batch members create', () => {
            const addsTrack = { type: 'addTrack', payload: { id: 'batch-track', kind: 'audio' } } as const;
            const addsDevice = {
                type: 'addDevice',
                payload: { trackId: 'batch-track', deviceType: 'builtin-eq', deviceId: 'batch-device' },
            } as const;
            const removesIt = {
                type: 'removeDevice',
                payload: { deviceId: 'batch-device', expectedFrozen: false },
            } as const;
            const freezes = { type: 'freezeTrack', payload: { trackId: 'batch-track' } } as const;

            it('validates the stamped removal while the planned track is unfrozen', () => {
                mocks.getTrackStoreState.mockReturnValue({ tracks: [] });

                expect(
                    handleRemoveDevice.validate?.(removesIt, {
                        actionIndex: 2,
                        actions: [addsTrack, addsDevice, removesIt],
                    })
                ).toBe(true);
            });

            it('rejects the stamped removal when the planned track is frozen', () => {
                mocks.getTrackStoreState.mockReturnValue({ tracks: [] });

                expect(
                    handleRemoveDevice.validate?.(removesIt, {
                        actionIndex: 3,
                        actions: [addsTrack, addsDevice, freezes, removesIt],
                    })
                ).toBe(false);
            });
        });

        describe('a freeze change an earlier batch member makes', () => {
            const unfreezes = { type: 'unfreezeTrack', payload: { trackId: 't1' } } as const;
            const freezes = { type: 'freezeTrack', payload: { trackId: 't1' } } as const;
            const removesUnfrozen = {
                type: 'removeDevice',
                payload: { deviceId: 'd1', expectedFrozen: false },
            } as const;
            const removesFrozen = { type: 'removeDevice', payload: { deviceId: 'd1', expectedFrozen: true } } as const;

            it('validates a removal stamped unfrozen after an unfreeze of a frozen track', () => {
                mocks.getTrackStoreState.mockReturnValue(chainWith(true));

                expect(
                    handleRemoveDevice.validate?.(removesUnfrozen, {
                        actionIndex: 1,
                        actions: [unfreezes, removesUnfrozen],
                    })
                ).toBe(true);
            });

            it('validates a removal stamped frozen after a freeze of an unfrozen track', () => {
                mocks.getTrackStoreState.mockReturnValue(chainWith(false));

                expect(
                    handleRemoveDevice.validate?.(removesFrozen, { actionIndex: 1, actions: [freezes, removesFrozen] })
                ).toBe(true);
            });
        });

        it('removes from a track whose freeze state matches', () => {
            mocks.getTrackStoreState.mockReturnValue(chainWith(false));
            mocks.prepareRemoveDevice.mockReturnValue('written');

            expect(handleRemoveDevice.execute(planned)).toEqual({ status: 'written' });
            expect(handleRemoveDevice.validate?.(planned, { actionIndex: 0, actions: [planned] })).toBe(true);
        });
    });

    describe('guarded redoAction and session entry validation', () => {
        it('emits a guarded redoAction carrying expectedTrackId, expectedDeviceIds, and expectedFrozen', () => {
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [{ id: 't1', frozen: false, devices: [{ id: 'd0' }, { id: 'd1', type: 'builtin-eq' }] }],
            });

            const desc = handleRemoveDevice.describe({
                type: 'removeDevice',
                payload: { deviceId: 'd1' },
            });

            expect(desc.redoAction).toEqual({
                type: 'removeDevice',
                payload: {
                    deviceId: 'd1',
                    expectedTrackId: 't1',
                    expectedDeviceIds: ['d0', 'd1'],
                    expectedFrozen: false,
                },
            });
            if (desc.redoAction?.type !== 'removeDevice') {
                throw new Error('Expected guarded removeDevice redoAction');
            }

            // Redo conflicts when collaborator froze track, changed chain, or removed target
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [{ id: 't1', frozen: true, devices: [{ id: 'd0' }, { id: 'd1' }] }],
            });
            expect(handleRemoveDevice.execute(desc.redoAction)).toEqual({ status: 'conflict' });

            mocks.getTrackStoreState.mockReturnValue({
                tracks: [{ id: 't1', frozen: false, devices: [{ id: 'd0' }, { id: 'd1' }, { id: 'd2' }] }],
            });
            expect(handleRemoveDevice.execute(desc.redoAction)).toEqual({ status: 'conflict' });

            mocks.getTrackStoreState.mockReturnValue({
                tracks: [{ id: 't1', frozen: false, devices: [{ id: 'd0' }] }],
            });
            expect(handleRemoveDevice.execute(desc.redoAction)).toEqual({ status: 'conflict' });
            expect(mocks.prepareRemoveDevice).not.toHaveBeenCalled();
        });

        it('requires guarded redoAction and rejects missing or mismatched redoAction in validateSessionEntry', () => {
            const action = { type: 'removeDevice', payload: { deviceId: 'd1' } } as const;
            const inverseAction = {
                type: 'restoreDevice',
                payload: {
                    trackId: 't1',
                    deviceSnapshot: {
                        id: 'd1',
                        name: 'Grinder',
                        type: 'grinder',
                        bypassed: false,
                        parameterValues: {},
                    },
                    deviceIndex: 0,
                    expectedDeviceIds: [],
                    expectedFrozen: false,
                    removedOwner: { trackObjectId: 'trk-obj', deviceObjectId: 'dev-obj' },
                },
            } as const;

            expect(handleRemoveDevice.validateSessionEntry?.({ action, inverseAction })).toBe(false);
            expect(
                handleRemoveDevice.validateSessionEntry?.({
                    action,
                    inverseAction,
                    redoAction: {
                        type: 'removeDevice',
                        payload: {
                            deviceId: 'd1',
                            expectedTrackId: 't1',
                            expectedDeviceIds: ['d1'],
                            expectedFrozen: false,
                        },
                    },
                })
            ).toBe(true);
            expect(
                handleRemoveDevice.validateSessionEntry?.({
                    action,
                    inverseAction,
                    redoAction: {
                        type: 'removeDevice',
                        payload: {
                            deviceId: 'd1',
                            expectedTrackId: 't-other',
                            expectedDeviceIds: ['d1'],
                        },
                    },
                })
            ).toBe(false);
        });

        it('rejects tampered freeze guards and device chains in recorded removeDevice session entries', () => {
            const owner = { trackObjectId: 'trk-obj', deviceObjectId: 'dev-obj' };
            type RemoveEntry = {
                action: Extract<AppAction, { type: 'removeDevice' }>;
                inverseAction: Extract<AppAction, { type: 'restoreDevice' }>;
                redoAction: Extract<AppAction, { type: 'removeDevice' }>;
            };
            const validEntry = (): RemoveEntry => ({
                action: { type: 'removeDevice', payload: { deviceId: 'd1' } },
                inverseAction: {
                    type: 'restoreDevice',
                    payload: {
                        trackId: 't1',
                        deviceSnapshot: {
                            id: 'd1',
                            name: 'Grinder',
                            type: 'grinder',
                            bypassed: false,
                            parameterValues: {},
                        },
                        deviceIndex: 0,
                        expectedDeviceIds: [] as string[],
                        expectedFrozen: false,
                        removedOwner: owner,
                    },
                },
                redoAction: {
                    type: 'removeDevice',
                    payload: {
                        deviceId: 'd1',
                        expectedTrackId: 't1',
                        expectedDeviceIds: ['d1'] as string[],
                        expectedFrozen: false,
                    },
                },
            });

            expect(handleRemoveDevice.validateSessionEntry?.(validEntry())).toBe(true);

            const withoutInverseFrozen = validEntry();
            delete withoutInverseFrozen.inverseAction.payload.expectedFrozen;
            expect(handleRemoveDevice.validateSessionEntry?.(withoutInverseFrozen)).toBe(false);

            const withoutRedoFrozen = validEntry();
            delete withoutRedoFrozen.redoAction.payload.expectedFrozen;
            expect(handleRemoveDevice.validateSessionEntry?.(withoutRedoFrozen)).toBe(false);

            const withoutBothFrozen = validEntry();
            delete withoutBothFrozen.inverseAction.payload.expectedFrozen;
            delete withoutBothFrozen.redoAction.payload.expectedFrozen;
            expect(handleRemoveDevice.validateSessionEntry?.(withoutBothFrozen)).toBe(false);

            const differentRedoChain = validEntry();
            differentRedoChain.redoAction.payload.expectedDeviceIds = ['d-other'];
            expect(handleRemoveDevice.validateSessionEntry?.(differentRedoChain)).toBe(false);

            const redoMissingRemoved = validEntry();
            redoMissingRemoved.redoAction.payload.expectedDeviceIds = [];
            expect(handleRemoveDevice.validateSessionEntry?.(redoMissingRemoved)).toBe(false);

            const redoDuplicatedRemoved = validEntry();
            redoDuplicatedRemoved.redoAction.payload.expectedDeviceIds = ['d1', 'd1'];
            expect(handleRemoveDevice.validateSessionEntry?.(redoDuplicatedRemoved)).toBe(false);

            const inverseChainMismatch = validEntry();
            inverseChainMismatch.redoAction.payload.expectedDeviceIds = ['d0', 'd1'];
            inverseChainMismatch.inverseAction.payload.expectedDeviceIds = ['d-other'];
            expect(handleRemoveDevice.validateSessionEntry?.(inverseChainMismatch)).toBe(false);

            const inverseKeepsRemoved = validEntry();
            inverseKeepsRemoved.inverseAction.payload.expectedDeviceIds = ['d1'];
            expect(handleRemoveDevice.validateSessionEntry?.(inverseKeepsRemoved)).toBe(false);

            const actionChainMismatch = validEntry();
            actionChainMismatch.action.payload = {
                deviceId: 'd1',
                expectedDeviceIds: ['d0', 'd1'],
            };
            expect(handleRemoveDevice.validateSessionEntry?.(actionChainMismatch)).toBe(false);

            const actionFrozenMismatch = validEntry();
            actionFrozenMismatch.action.payload = {
                deviceId: 'd1',
                expectedFrozen: true,
            };
            expect(handleRemoveDevice.validateSessionEntry?.(actionFrozenMismatch)).toBe(false);

            const actionTrackMismatch = validEntry();
            actionTrackMismatch.action.payload = {
                deviceId: 'd1',
                expectedTrackId: 't-other',
            };
            expect(handleRemoveDevice.validateSessionEntry?.(actionTrackMismatch)).toBe(false);

            const orderedChain = validEntry();
            orderedChain.redoAction.payload.expectedDeviceIds = ['d0', 'd1', 'd2'];
            orderedChain.inverseAction.payload.expectedDeviceIds = ['d0', 'd2'];
            expect(handleRemoveDevice.validateSessionEntry?.(orderedChain)).toBe(true);

            const guardedForward = validEntry();
            guardedForward.action.payload = {
                deviceId: 'd1',
                expectedTrackId: 't1',
                expectedDeviceIds: ['d1'],
                expectedFrozen: false,
            };
            expect(handleRemoveDevice.validateSessionEntry?.(guardedForward)).toBe(true);

            mocks.getTrackStoreState.mockReturnValue({
                tracks: [
                    {
                        id: 't1',
                        frozen: false,
                        devices: [{ id: 'd1', type: 'grinder', name: 'Grinder', bypassed: false, parameterValues: {} }],
                    },
                ],
            });
            mocks.prepareRemoveDevice.mockReturnValue('written');
            const replay = validEntry();
            expect(handleRemoveDevice.execute(replay.redoAction)).toMatchObject({ status: 'written' });
        });

        it('emits inverseAction.payload.expectedFrozen matching live and planned batch track freeze state', () => {
            const device = {
                id: 'd1',
                name: 'EQ',
                type: 'builtin-eq',
                bypassed: false,
                parameterValues: {},
            };
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [{ id: 't1', frozen: false, devices: [device] }],
            });

            const descUnfrozen = handleRemoveDevice.describe({ type: 'removeDevice', payload: { deviceId: 'd1' } });
            expect(descUnfrozen.inverseAction).toMatchObject({
                type: 'restoreDevice',
                payload: { trackId: 't1', expectedFrozen: false },
            });

            mocks.getTrackStoreState.mockReturnValue({
                tracks: [{ id: 't1', frozen: true, devices: [device] }],
            });
            const descFrozen = handleRemoveDevice.describe({ type: 'removeDevice', payload: { deviceId: 'd1' } });
            expect(descFrozen.inverseAction).toMatchObject({
                type: 'restoreDevice',
                payload: { trackId: 't1', expectedFrozen: true },
            });

            // Planned batch freeze change before removeDevice in the same batch
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [{ id: 't1', frozen: false, devices: [device] }],
            });
            const freezes = { type: 'freezeTrack', payload: { trackId: 't1' } } as const;
            const removes = { type: 'removeDevice', payload: { deviceId: 'd1' } } as const;
            const descPlanned = handleRemoveDevice.describe(removes, {
                actions: [freezes, removes],
                actionIndex: 1,
            });
            expect(descPlanned.inverseAction).toMatchObject({
                type: 'restoreDevice',
                payload: { trackId: 't1', expectedFrozen: true },
            });
        });

        it('captures post-batch expectedDeviceIds and sibling-adjusted indices when earlier batch actions mutate the chain', () => {
            const eq = { id: 'eq', name: 'EQ', type: 'builtin-eq', bypassed: false, parameterValues: {} };
            const delay = { id: 'delay', name: 'Delay', type: 'builtin-delay', bypassed: false, parameterValues: {} };
            const reverb = {
                id: 'reverb',
                name: 'Reverb',
                type: 'builtin-reverb',
                bypassed: false,
                parameterValues: {},
            };

            // 1. [addDevice(d2), removeDevice(eq)] on [eq] -> inverse expects ['d2'], not []
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [{ id: 't1', kind: 'audio', frozen: false, devices: [eq] }],
            });
            const adds = {
                type: 'addDevice',
                payload: { trackId: 't1', deviceType: 'builtin-delay', deviceId: 'd2' },
            } as const;
            const removesEq = { type: 'removeDevice', payload: { deviceId: 'eq' } } as const;
            const addThenRemove = handleRemoveDevice.describe(removesEq, {
                actions: [adds, removesEq],
                actionIndex: 1,
            });
            expect(addThenRemove.inverseAction).toMatchObject({
                type: 'restoreDevice',
                payload: { trackId: 't1', deviceIndex: 0, expectedDeviceIds: ['d2'], expectedFrozen: false },
            });

            // 2. [removeDevice(eq), removeDevice(reverb)] on [eq, delay, reverb]
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [{ id: 't1', kind: 'audio', frozen: false, devices: [eq, delay, reverb] }],
            });
            const removesReverb = { type: 'removeDevice', payload: { deviceId: 'reverb' } } as const;
            const forwardPair = [removesEq, removesReverb];
            expect(
                handleRemoveDevice.describe(removesEq, { actions: forwardPair, actionIndex: 0 }).inverseAction
            ).toMatchObject({
                type: 'restoreDevice',
                payload: { deviceIndex: 0, expectedDeviceIds: ['delay', 'reverb'] },
            });
            expect(
                handleRemoveDevice.describe(removesReverb, { actions: forwardPair, actionIndex: 1 }).inverseAction
            ).toMatchObject({
                type: 'restoreDevice',
                payload: { deviceIndex: 2, expectedDeviceIds: ['delay'] },
            });

            // 3. [removeDevice(reverb), removeDevice(eq)] on [eq, delay, reverb]
            const reversePair = [removesReverb, removesEq];
            expect(
                handleRemoveDevice.describe(removesReverb, { actions: reversePair, actionIndex: 0 }).inverseAction
            ).toMatchObject({
                type: 'restoreDevice',
                payload: { deviceIndex: 2, expectedDeviceIds: ['eq', 'delay'] },
            });
            expect(
                handleRemoveDevice.describe(removesEq, { actions: reversePair, actionIndex: 1 }).inverseAction
            ).toMatchObject({
                type: 'restoreDevice',
                payload: { deviceIndex: 0, expectedDeviceIds: ['delay'] },
            });

            // 4. [removeDevice(delay), removeDevice(eq), removeDevice(reverb)] -> adjusted indices 1, 0, 2
            const removesDelay = { type: 'removeDevice', payload: { deviceId: 'delay' } } as const;
            const triple = [removesDelay, removesEq, removesReverb];
            expect(
                handleRemoveDevice.describe(removesReverb, { actions: triple, actionIndex: 2 }).inverseAction
            ).toMatchObject({
                type: 'restoreDevice',
                payload: { deviceIndex: 2, expectedDeviceIds: [] },
            });
        });
    });
});
