import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';

import { handleAddSend } from '../handleAddSend';
import { handleRemoveSend } from '../handleRemoveSend';
import { handleReorderDevices } from '../handleReorderDevices';
import { handleSetSend } from '../handleSetSend';

type AddSendAction = Extract<AppAction, { type: 'addSend' }>;
type RemoveSendAction = Extract<AppAction, { type: 'removeSend' }>;
type SetSendAction = Extract<AppAction, { type: 'setSend' }>;
type ReorderAction = Extract<AppAction, { type: 'reorderDevices' }>;
type ReorderTopology = ReorderAction['payload']['expectedBefore'];
type ReorderDevice = ReorderTopology['devices'][number];

const mocks = vi.hoisted(() => ({
    applyDeviceChainRuntimeDelta: vi.fn(() => ({ acceptance: 'accepted', application: 'applied' })),
    getTrackStoreState: vi.fn(),
    removeSend: vi.fn(),
    reorderDevicesInProject: vi.fn(),
    setSend: vi.fn(),
}));

vi.mock('../../../useCases/device/applyDeviceChainRuntimeDelta', () => ({
    applyDeviceChainRuntimeDelta: mocks.applyDeviceChainRuntimeDelta,
}));
vi.mock('../../../useCases/device/reorderDevices', () => ({ reorderDevicesInProject: mocks.reorderDevicesInProject }));
vi.mock('../../../useCases/device/sendManagement/removeSend', () => ({ removeSend: mocks.removeSend }));
vi.mock('../../../useCases/device/sendManagement/setSend', () => ({ setSend: mocks.setSend }));
vi.mock('../../../useCases/getTrackStoreState', () => ({ getTrackStoreState: mocks.getTrackStoreState }));

function reorderEntry(action: ReorderAction): HandlerSessionActionEntry {
    const d = handleReorderDevices.describe(action);
    return { action, inverseAction: d.inverseAction ?? null, redoAction: d.redoAction };
}
function addSendEntry(action: AddSendAction): HandlerSessionActionEntry {
    const d = handleAddSend.describe(action);
    return { action, inverseAction: d.inverseAction ?? null, redoAction: d.redoAction };
}
function removeSendEntry(action: RemoveSendAction): HandlerSessionActionEntry {
    const d = handleRemoveSend.describe(action);
    return { action, inverseAction: d.inverseAction ?? null, redoAction: d.redoAction };
}
function setSendEntry(action: SetSendAction): HandlerSessionActionEntry {
    const d = handleSetSend.describe(action);
    return { action, inverseAction: d.inverseAction ?? null, redoAction: d.redoAction };
}
function checkReorder(entry: HandlerSessionActionEntry): boolean | undefined {
    return handleReorderDevices.validateSessionEntry?.(entry);
}
function checkAddSend(entry: HandlerSessionActionEntry): boolean | undefined {
    return handleAddSend.validateSessionEntry?.(entry);
}
function checkRemoveSend(entry: HandlerSessionActionEntry): boolean | undefined {
    return handleRemoveSend.validateSessionEntry?.(entry);
}
function checkSetSend(entry: HandlerSessionActionEntry): boolean | undefined {
    return handleSetSend.validateSessionEntry?.(entry);
}

const device1: ReorderDevice = { id: 'd1', type: 'eq', parameterIds: [] };
const device2: ReorderDevice = { id: 'd2', type: 'comp', externalInstanceId: 'ext-2', parameterIds: ['ratio', 'mix'] };
const device3: ReorderDevice = { id: 'd3', type: 'delay', parameterIds: [] };
const beforeTopology: ReorderTopology = { id: 't1', kind: 'audio', devices: [device1, device2, device3] };
const afterTopology: ReorderTopology = { id: 't1', kind: 'audio', devices: [device3, device1, device2] };

const reorderForward: ReorderAction = {
    type: 'reorderDevices',
    payload: {
        trackId: 't1',
        deviceId: 'd3',
        targetIndex: 0,
        expectedBefore: beforeTopology,
        expectedProjectRevision: 'rev-1',
    },
};
const reorderInverse: ReorderAction = {
    type: 'reorderDevices',
    payload: { trackId: 't1', deviceId: 'd3', targetIndex: 2, expectedBefore: afterTopology },
};
const reorderBase: HandlerSessionActionEntry = { action: reorderForward, inverseAction: reorderInverse };

const addSendForward: AddSendAction = { type: 'addSend', payload: { trackId: 't1', busId: 'bus-1', level: 0.5 } };
const addSendInverse: RemoveSendAction = {
    type: 'removeSend',
    payload: { trackId: 't1', busId: 'bus-1', expectedLevel: 0.5, expectedPreFader: false },
};
const addSendRedo: AddSendAction = {
    type: 'addSend',
    payload: { trackId: 't1', busId: 'bus-1', level: 0.5, preFader: false, expectedAbsent: true },
};
const addSendBase: HandlerSessionActionEntry = {
    action: addSendForward,
    inverseAction: addSendInverse,
    redoAction: addSendRedo,
};

const removeSendForward: RemoveSendAction = {
    type: 'removeSend',
    payload: { trackId: 't1', busId: 'bus-1', expectedLevel: 0.7, expectedPreFader: true },
};
const removeSendInverse: AddSendAction = {
    type: 'addSend',
    payload: { trackId: 't1', busId: 'bus-1', level: 0.7, preFader: true, expectedAbsent: true },
};
const removeSendRedo: RemoveSendAction = {
    type: 'removeSend',
    payload: { trackId: 't1', busId: 'bus-1', expectedLevel: 0.7, expectedPreFader: true },
};
const removeSendBase: HandlerSessionActionEntry = {
    action: removeSendForward,
    inverseAction: removeSendInverse,
    redoAction: removeSendRedo,
};

const setSendForward: SetSendAction = {
    type: 'setSend',
    payload: { trackId: 't1', busId: 'bus-1', level: 0.5, preFader: true },
};
const setSendInverse: SetSendAction = {
    type: 'setSend',
    payload: { trackId: 't1', busId: 'bus-1', level: 0.2, preFader: false, expectedLevel: 0.5, expectedPreFader: true },
};
const setSendRedo: SetSendAction = {
    type: 'setSend',
    payload: { trackId: 't1', busId: 'bus-1', level: 0.5, preFader: true, expectedLevel: 0.2, expectedPreFader: false },
};
const setSendBase: HandlerSessionActionEntry = {
    action: setSendForward,
    inverseAction: setSendInverse,
    redoAction: setSendRedo,
};

const reorderForgeryEntries: readonly { name: string; entry: HandlerSessionActionEntry }[] = [
    {
        name: 'wrong inverse targetIndex',
        entry: {
            ...reorderBase,
            inverseAction: { type: 'reorderDevices', payload: { ...reorderInverse.payload, targetIndex: 1 } },
        },
    },
    {
        name: 'inverse expectedBefore not moved',
        entry: {
            ...reorderBase,
            inverseAction: {
                type: 'reorderDevices',
                payload: { ...reorderInverse.payload, expectedBefore: beforeTopology },
            },
        },
    },
    {
        name: 'inverse expectedBefore wrong device field',
        entry: {
            ...reorderBase,
            inverseAction: {
                type: 'reorderDevices',
                payload: {
                    ...reorderInverse.payload,
                    expectedBefore: { ...afterTopology, devices: [{ ...device3, type: 'other' }, device1, device2] },
                },
            },
        },
    },
    {
        name: 'cross-track inverse',
        entry: {
            ...reorderBase,
            inverseAction: { type: 'reorderDevices', payload: { ...reorderInverse.payload, trackId: 'other' } },
        },
    },
    {
        name: 'cross-device inverse',
        entry: {
            ...reorderBase,
            inverseAction: { type: 'reorderDevices', payload: { ...reorderInverse.payload, deviceId: 'd1' } },
        },
    },
    {
        name: 'unexpected project revision on inverse',
        entry: {
            ...reorderBase,
            inverseAction: {
                type: 'reorderDevices',
                payload: { ...reorderInverse.payload, expectedProjectRevision: 'rev-1' },
            },
        },
    },
    { name: 'unexpected redoAction', entry: { ...reorderBase, redoAction: reorderForward } },
    {
        name: 'null inverse with redoAction',
        entry: { action: reorderForward, inverseAction: null, redoAction: reorderForward },
    },
    {
        name: 'mismatched inverse type',
        entry: { ...reorderBase, inverseAction: { type: 'removeSend', payload: { trackId: 't1', busId: 'bus-1' } } },
    },
    { name: 'wrong forward type', entry: { ...reorderBase, action: addSendForward } },
];

const addSendForgeryEntries: readonly { name: string; entry: HandlerSessionActionEntry }[] = [
    {
        name: 'inverse missing expectedLevel',
        entry: {
            ...addSendBase,
            inverseAction: { type: 'removeSend', payload: { trackId: 't1', busId: 'bus-1', expectedPreFader: false } },
        },
    },
    {
        name: 'inverse missing expectedPreFader',
        entry: {
            ...addSendBase,
            inverseAction: { type: 'removeSend', payload: { trackId: 't1', busId: 'bus-1', expectedLevel: 0.5 } },
        },
    },
    {
        name: 'redo missing level',
        entry: {
            ...addSendBase,
            redoAction: {
                type: 'addSend',
                payload: { trackId: 't1', busId: 'bus-1', preFader: false, expectedAbsent: true },
            },
        },
    },
    {
        name: 'redo missing preFader',
        entry: {
            ...addSendBase,
            redoAction: {
                type: 'addSend',
                payload: { trackId: 't1', busId: 'bus-1', level: 0.5, expectedAbsent: true },
            },
        },
    },
    {
        name: 'redo missing expectedAbsent',
        entry: {
            ...addSendBase,
            redoAction: { type: 'addSend', payload: { trackId: 't1', busId: 'bus-1', level: 0.5, preFader: false } },
        },
    },
    {
        name: 'cross-track inverse',
        entry: {
            ...addSendBase,
            inverseAction: { ...addSendInverse, payload: { ...addSendInverse.payload, trackId: 'other' } },
        },
    },
    {
        name: 'cross-bus redo',
        entry: { ...addSendBase, redoAction: { ...addSendRedo, payload: { ...addSendRedo.payload, busId: 'bus-2' } } },
    },
    {
        name: 'wrong guard value',
        entry: {
            ...addSendBase,
            inverseAction: { ...addSendInverse, payload: { ...addSendInverse.payload, expectedLevel: 0.8 } },
        },
    },
    {
        name: 'consistent wrong linearized level',
        entry: {
            ...addSendBase,
            inverseAction: { ...addSendInverse, payload: { ...addSendInverse.payload, expectedLevel: 0.8 } },
            redoAction: { ...addSendRedo, payload: { ...addSendRedo.payload, level: 0.8 } },
        },
    },
    {
        name: 'forward preFader mismatch',
        entry: {
            ...addSendBase,
            action: { type: 'addSend', payload: { trackId: 't1', busId: 'bus-1', level: 0.5, preFader: true } },
        },
    },
    { name: 'mismatched inverse type', entry: { ...addSendBase, inverseAction: addSendRedo } },
    { name: 'mismatched redo type', entry: { ...addSendBase, redoAction: removeSendRedo } },
    { name: 'null inverse with redo', entry: { ...addSendBase, inverseAction: null } },
    { name: 'wrong forward type', entry: { ...addSendBase, action: setSendForward } },
];

const removeSendForgeryEntries: readonly { name: string; entry: HandlerSessionActionEntry }[] = [
    {
        name: 'inverse missing level',
        entry: {
            ...removeSendBase,
            inverseAction: {
                type: 'addSend',
                payload: { trackId: 't1', busId: 'bus-1', preFader: true, expectedAbsent: true },
            },
        },
    },
    {
        name: 'inverse missing expectedAbsent',
        entry: {
            ...removeSendBase,
            inverseAction: { type: 'addSend', payload: { trackId: 't1', busId: 'bus-1', level: 0.7, preFader: true } },
        },
    },
    {
        name: 'redo missing expectedLevel',
        entry: {
            ...removeSendBase,
            redoAction: { type: 'removeSend', payload: { trackId: 't1', busId: 'bus-1', expectedPreFader: true } },
        },
    },
    {
        name: 'redo missing expectedPreFader',
        entry: {
            ...removeSendBase,
            redoAction: { type: 'removeSend', payload: { trackId: 't1', busId: 'bus-1', expectedLevel: 0.7 } },
        },
    },
    {
        name: 'cross-track inverse',
        entry: {
            ...removeSendBase,
            inverseAction: { ...removeSendInverse, payload: { ...removeSendInverse.payload, trackId: 'other' } },
        },
    },
    {
        name: 'cross-bus redo',
        entry: {
            ...removeSendBase,
            redoAction: { ...removeSendRedo, payload: { ...removeSendRedo.payload, busId: 'bus-2' } },
        },
    },
    {
        name: 'wrong inverse level',
        entry: {
            ...removeSendBase,
            inverseAction: { ...removeSendInverse, payload: { ...removeSendInverse.payload, level: 0.4 } },
        },
    },
    {
        name: 'wrong redo preFader guard',
        entry: {
            ...removeSendBase,
            redoAction: { ...removeSendRedo, payload: { ...removeSendRedo.payload, expectedPreFader: false } },
        },
    },
    { name: 'mismatched inverse type', entry: { ...removeSendBase, inverseAction: removeSendRedo } },
    { name: 'mismatched redo type', entry: { ...removeSendBase, redoAction: removeSendInverse } },
    { name: 'null inverse with redo', entry: { ...removeSendBase, inverseAction: null } },
    { name: 'wrong forward type', entry: { ...removeSendBase, action: addSendForward } },
];

const setSendForgeryEntries: readonly { name: string; entry: HandlerSessionActionEntry }[] = [
    {
        name: 'inverse missing expectedLevel',
        entry: {
            ...setSendBase,
            inverseAction: { type: 'setSend', payload: { ...setSendInverse.payload, expectedLevel: undefined } },
        },
    },
    {
        name: 'redo missing expectedPreFader',
        entry: {
            ...setSendBase,
            redoAction: { type: 'setSend', payload: { ...setSendRedo.payload, expectedPreFader: undefined } },
        },
    },
    {
        name: 'inverse missing level',
        entry: {
            ...setSendBase,
            inverseAction: { type: 'setSend', payload: { ...setSendInverse.payload, level: undefined } },
        },
    },
    {
        name: 'redo missing preFader',
        entry: {
            ...setSendBase,
            redoAction: { type: 'setSend', payload: { ...setSendRedo.payload, preFader: undefined } },
        },
    },
    {
        name: 'cross-track inverse',
        entry: {
            ...setSendBase,
            inverseAction: { ...setSendInverse, payload: { ...setSendInverse.payload, trackId: 'other' } },
        },
    },
    {
        name: 'cross-bus redo',
        entry: { ...setSendBase, redoAction: { ...setSendRedo, payload: { ...setSendRedo.payload, busId: 'bus-2' } } },
    },
    {
        name: 'wrong inverse expectedLevel',
        entry: {
            ...setSendBase,
            inverseAction: { ...setSendInverse, payload: { ...setSendInverse.payload, expectedLevel: 0.9 } },
        },
    },
    {
        name: 'wrong redo expectedLevel',
        entry: {
            ...setSendBase,
            redoAction: { ...setSendRedo, payload: { ...setSendRedo.payload, expectedLevel: 0.3 } },
        },
    },
    {
        name: 'wrong inverse expectedPreFader',
        entry: {
            ...setSendBase,
            inverseAction: { ...setSendInverse, payload: { ...setSendInverse.payload, expectedPreFader: false } },
        },
    },
    {
        name: 'consistent tap point mismatch with forward',
        entry: {
            ...setSendBase,
            inverseAction: { ...setSendInverse, payload: { ...setSendInverse.payload, expectedPreFader: false } },
            redoAction: { ...setSendRedo, payload: { ...setSendRedo.payload, preFader: false } },
        },
    },
    {
        name: 'consistent wrong linearized level',
        entry: {
            ...setSendBase,
            inverseAction: { ...setSendInverse, payload: { ...setSendInverse.payload, expectedLevel: 0.9 } },
            redoAction: { ...setSendRedo, payload: { ...setSendRedo.payload, level: 0.9 } },
        },
    },
    { name: 'mismatched leg type', entry: { ...setSendBase, inverseAction: addSendInverse } },
    { name: 'null inverse with redo', entry: { ...setSendBase, inverseAction: null } },
    { name: 'wrong forward type', entry: { ...setSendBase, action: addSendForward } },
];

describe('device forward session entry validators (#9526)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                { id: 't1', kind: 'audio', sends: [{ busId: 'bus-1', level: 0.2, preFader: false }] },
                { id: 'bus-1', kind: 'bus', sends: [] },
            ],
        });
    });

    it('defines validateSessionEntry on all four device handlers', () => {
        expect(handleAddSend.validateSessionEntry).toBeDefined();
        expect(handleRemoveSend.validateSessionEntry).toBeDefined();
        expect(handleReorderDevices.validateSessionEntry).toBeDefined();
        expect(handleSetSend.validateSessionEntry).toBeDefined();
    });

    it('accepts genuine reorderDevices describe entries including same-index and omitted redoAction', () => {
        const entries = [
            reorderEntry(reorderForward),
            reorderEntry({
                type: 'reorderDevices',
                payload: { trackId: 't1', deviceId: 'd3', targetIndex: 2, expectedBefore: beforeTopology },
            }),
            reorderEntry({
                type: 'reorderDevices',
                payload: { trackId: 't1', deviceId: 'd3', targetIndex: 99, expectedBefore: beforeTopology },
            }),
            reorderEntry({
                type: 'reorderDevices',
                payload: {
                    trackId: 't1',
                    deviceId: 'd3',
                    targetIndex: 0,
                    expectedBefore: { ...beforeTopology, id: 'other' },
                },
            }),
            reorderBase,
        ];
        expect(entries.map(checkReorder)).toEqual([true, true, true, true, true]);
    });

    it.each(reorderForgeryEntries)('rejects forged reorderDevices entry: $name', ({ entry }) => {
        expect(checkReorder(entry)).toBe(false);
    });

    it('accepts genuine addSend describe entries across level forms, preFader, and created-track branch', () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', kind: 'audio', sends: [] }] });
        const present = [
            addSendEntry(addSendForward),
            addSendEntry({ type: 'addSend', payload: { trackId: 't1', busId: 'bus-1', levelDb: -6, preFader: true } }),
            addSendEntry({ type: 'addSend', payload: { trackId: 't1', busId: 'bus-1', deltaDb: -12 } }),
        ];
        mocks.getTrackStoreState.mockReturnValue({ tracks: [] });
        const createdInBatch = addSendEntry({
            type: 'addSend',
            payload: { trackId: 't1', busId: 'bus-1', level: 0.25, expectedAbsent: true },
        });
        expect([...present, createdInBatch].map(checkAddSend)).toEqual([true, true, true, true]);
    });

    it('accepts genuine addSend null-inverse branches paired with undefined redoAction', () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [] });
        const missingTrack = addSendEntry(addSendForward);
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', kind: 'audio', sends: [{ busId: 'bus-1', level: 0.2, preFader: false }] }],
        });
        const duplicateSend = addSendEntry(addSendForward);
        const noLevel = addSendEntry({ type: 'addSend', payload: { trackId: 't1', busId: 'bus-1' } });
        expect([missingTrack, duplicateSend, noLevel].map(checkAddSend)).toEqual([true, true, true]);
    });

    it.each(addSendForgeryEntries)('rejects forged addSend entry: $name', ({ entry }) => {
        expect(checkAddSend(entry)).toBe(false);
    });

    it('accepts genuine removeSend describe entries for unguarded, partial, and full guard forwards', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', kind: 'audio', sends: [{ busId: 'bus-1', level: 0.7, preFader: true }] }],
        });
        const entries = [
            removeSendEntry({ type: 'removeSend', payload: { trackId: 't1', busId: 'bus-1' } }),
            removeSendEntry({ type: 'removeSend', payload: { trackId: 't1', busId: 'bus-1', expectedLevel: 0.7 } }),
            removeSendEntry(removeSendForward),
        ];
        expect(entries.map(checkRemoveSend)).toEqual([true, true, true]);
    });

    it('accepts genuine removeSend null-inverse branches and typed literal base entry', () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', kind: 'audio', sends: [] }] });
        const noSend = removeSendEntry(removeSendForward);
        mocks.getTrackStoreState.mockReturnValue({ tracks: [] });
        const noTrack = removeSendEntry(removeSendForward);
        const entry: HandlerSessionActionEntry = removeSendBase;
        expect([noSend, noTrack, entry].map(checkRemoveSend)).toEqual([true, true, true]);
    });

    it.each(removeSendForgeryEntries)('rejects forged removeSend entry: $name', ({ entry }) => {
        expect(checkRemoveSend(entry)).toBe(false);
    });

    it('accepts genuine setSend describe entries across level forms, tap point, and guard combinations', () => {
        const entries = [
            setSendEntry(setSendForward),
            setSendEntry({ type: 'setSend', payload: { trackId: 't1', busId: 'bus-1', levelDb: -6 } }),
            setSendEntry({ type: 'setSend', payload: { trackId: 't1', busId: 'bus-1', deltaDb: -3 } }),
            setSendEntry({ type: 'setSend', payload: { trackId: 't1', busId: 'bus-1', level: 0.2, preFader: true } }),
            setSendEntry({
                type: 'setSend',
                payload: { trackId: 't1', busId: 'bus-1', level: 0.5, expectedLevel: 0.2 },
            }),
            setSendEntry({
                type: 'setSend',
                payload: { trackId: 't1', busId: 'bus-1', level: 0.5, expectedPreFader: false },
            }),
        ];
        expect(entries.map(checkSetSend)).toEqual([true, true, true, true, true, true]);
    });

    it('accepts genuine setSend null-inverse branches and typed literal base entry', () => {
        const noLevel = setSendEntry({ type: 'setSend', payload: { trackId: 't1', busId: 'bus-1' } });
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', kind: 'audio', sends: [{ busId: 'bus-1', level: 0.2, preFader: false }] }],
        });
        const missingBus = setSendEntry(setSendForward);
        mocks.getTrackStoreState.mockReturnValue({ tracks: [] });
        const missingTrack = setSendEntry(setSendForward);
        const entry: HandlerSessionActionEntry = setSendBase;
        expect([noLevel, missingBus, missingTrack, entry].map(checkSetSend)).toEqual([true, true, true, true]);
    });

    it('accepts setSend preFader inheritance when forward omits preFader', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                { id: 't1', kind: 'audio', sends: [{ busId: 'bus-1', level: 0.2, preFader: true }] },
                { id: 'bus-1', kind: 'bus', sends: [] },
            ],
        });
        expect(
            checkSetSend(setSendEntry({ type: 'setSend', payload: { trackId: 't1', busId: 'bus-1', level: 0.5 } }))
        ).toBe(true);
    });

    it.each(setSendForgeryEntries)('rejects forged setSend entry: $name', ({ entry }) => {
        expect(checkSetSend(entry)).toBe(false);
    });
});
