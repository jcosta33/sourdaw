import { beforeEach, describe, expect, it, vi } from 'vitest';

import { undoHistoryStore } from '#/modules/Command/stores';
import {
    type AppAction,
    type HandlerDescribeResult,
    type HandlerSessionActionEntry,
    type HandlerValidationContext,
} from '#/utils/handlerContract';

import { createDefaultPattern, defaultStep, type ArpStep } from '../../models/ArpPattern';
import { type YeastProcessorInfo, type YeastState } from '../../stores/yeastStore';
import { handleAddYeastProcessor } from '../addYeastProcessor';
import { handleRemoveYeastProcessor } from '../removeYeastProcessor';
import { handleReorderYeastProcessor } from '../reorderYeastProcessor';
import { handleSetYeastArpPattern } from '../setYeastArpPattern';
import { handleSetYeastProcessorBypass } from '../setYeastProcessorBypass';
import { handleSetYeastProcessorParam } from '../setYeastProcessorParam';

const DEVICE_ID = 'yeast-1';

const mocks = vi.hoisted(
    (): {
        storeValue: { value: YeastState | null };
        projectDeviceIds: { value: string[] };
    } => ({
        storeValue: { value: null },
        projectDeviceIds: { value: ['yeast-1'] },
    })
);

vi.mock('../../stores/yeastStore', () => ({
    yeastStore: {
        get value() {
            return mocks.storeValue.value;
        },
        set: vi.fn((state: YeastState) => {
            mocks.storeValue.value = state;
        }),
    },
    setActiveYeastDevice: vi.fn(),
    getActiveYeastDeviceId: () => mocks.projectDeviceIds.value[0] ?? null,
    nonActiveYeastDeviceId: () => null,
    yeastDeviceIdsInProjectOrder: () => mocks.projectDeviceIds.value,
    readAllYeastRacks: () => [mocks.storeValue.value ?? { processors: [], uiLevel: 1 }],
    readAllYeastRackEntries: () => [],
    readYeastRack: () => mocks.storeValue.value,
    LEGACY_SHARED_RACK_DEVICE_ID: '__legacy_shared_rack__',
}));
vi.mock('../../engine/yeastRuntime', () => ({
    setYeastRuntimeProjection: vi.fn(),
    applyYeastRuntimeProjection: vi.fn(() => Promise.resolve()),
    getYeastRuntimeStatus: vi.fn(() => 'ready'),
    getYeastRuntimeError: vi.fn(() => undefined),
}));
vi.mock('../../useCases/addYeastProcessor', () => ({ addYeastProcessor: vi.fn(() => true) }));
vi.mock('../../useCases/removeYeastProcessor', () => ({ removeYeastProcessor: vi.fn(() => true) }));
vi.mock('../../useCases/reorderYeastProcessor', () => ({ reorderYeastProcessor: vi.fn(() => true) }));
vi.mock('../../useCases/commitYeastProjection', () => ({ commitYeastProjection: vi.fn() }));
vi.mock('../../useCases/commitYeastDeviceRack', () => ({ commitYeastDeviceRack: vi.fn(() => true) }));
vi.mock('../../useCases/restoreYeastGrooveAssignments', () => ({ restoreYeastGrooveAssignments: vi.fn(() => true) }));
vi.mock('../../useCases/readYeastGrooveAssignments', () => ({ readYeastGrooveAssignments: vi.fn(() => []) }));
vi.mock('../../useCases/setYeastArpPattern', () => ({ setYeastArpPattern: vi.fn(() => Promise.resolve(true)) }));
vi.mock('../../useCases/setYeastProcessorBypass', () => ({ setYeastProcessorBypass: vi.fn(() => true) }));
vi.mock('../../useCases/setYeastProcessorParam', () => ({
    CHORD_MEMORY_COMMAND_PARAMS: new Set(['learn', 'clear']),
    GROOVE_AMOUNT_PARAM: 'amount',
    setYeastProcessorParam: vi.fn(() => Promise.resolve(true)),
}));

type AddAction = Extract<AppAction, { type: 'addYeastProcessor' }>;
type RemoveAction = Extract<AppAction, { type: 'removeYeastProcessor' }>;
type ReorderAction = Extract<AppAction, { type: 'reorderYeastProcessor' }>;
type ArpAction = Extract<AppAction, { type: 'setYeastArpPattern' }>;
type BypassAction = Extract<AppAction, { type: 'setYeastProcessorBypass' }>;
type ParamAction = Extract<AppAction, { type: 'setYeastProcessorParam' }>;

type Validator = ((entry: HandlerSessionActionEntry) => boolean) | undefined;

function toEntry(action: AppAction, described: HandlerDescribeResult): HandlerSessionActionEntry {
    if (described.redoAction !== undefined) {
        return { action, inverseAction: described.inverseAction ?? null, redoAction: described.redoAction };
    }
    return { action, inverseAction: described.inverseAction ?? null };
}

function makeEntry(
    action: AppAction,
    inverseAction: AppAction | null,
    redoAction?: AppAction
): HandlerSessionActionEntry {
    if (redoAction !== undefined) {
        return { action, inverseAction, redoAction };
    }
    return { action, inverseAction };
}

function runValidator(validator: Validator, entry: HandlerSessionActionEntry): boolean {
    return validator?.(entry) === true;
}

function verdicts(validator: Validator, entries: HandlerSessionActionEntry[]): boolean[] {
    return entries.map((entry) => runValidator(validator, entry));
}

function arpProcessor(): YeastProcessorInfo {
    return { id: 'arp-1', type: 'arpeggiator', name: 'Arp', bypassed: false, params: { gate: 0.8 } };
}

function filterProcessor(): YeastProcessorInfo {
    return { id: 'flt-1', type: 'filter', name: 'Filter', bypassed: true, params: { cutoff: 0.5 } };
}

function seedProcessors(processors: YeastProcessorInfo[]): void {
    mocks.storeValue.value = { processors, uiLevel: 3 };
}

function arpPayload(steps: ArpStep[]): ArpAction['payload'] {
    return { processorId: 'arp-1', steps, deviceId: DEVICE_ID };
}

function patternWithVelocity(velocity: number): ArpStep[] {
    const steps = createDefaultPattern(8);
    steps[0] = { ...defaultStep(), velocity };
    return steps;
}

function addAction(overrides: Partial<AddAction['payload']> = {}): AddAction {
    const base: AddAction['payload'] = {
        processorId: 'new-1',
        type: 'arpeggiator',
        name: 'New Arp',
        deviceId: DEVICE_ID,
    };
    return { type: 'addYeastProcessor', payload: { ...base, ...overrides } };
}

function removeAction(overrides: Partial<RemoveAction['payload']> = {}): RemoveAction {
    const base = { processorId: 'flt-1', expectedProcessor: filterProcessor(), expectedIndex: 1, deviceId: DEVICE_ID };
    return { type: 'removeYeastProcessor', payload: { ...base, ...overrides } };
}

function freshAddEntryWithParams(params: Record<string, number>): HandlerSessionActionEntry {
    const action = addAction();
    const { inverseAction, redoAction } = handleAddYeastProcessor.describe(action);
    if (inverseAction?.type !== 'removeYeastProcessor' || redoAction?.type !== 'addYeastProcessor') {
        throw new Error('Expected fresh add legs');
    }
    const expectedProcessor = { ...inverseAction.payload.expectedProcessor, params };
    const inverse: RemoveAction = {
        type: 'removeYeastProcessor',
        payload: { ...inverseAction.payload, expectedProcessor },
    };
    return makeEntry(action, inverse, redoAction);
}

beforeEach(() => {
    vi.clearAllMocks();
    mocks.projectDeviceIds.value = [DEVICE_ID];
    seedProcessors([arpProcessor(), filterProcessor()]);
    undoHistoryStore.set({ past: [], future: [] });
});

describe('addYeastProcessor validateSessionEntry (#9526)', () => {
    it('accepts fresh-add and device-less fresh-add describe round trips', () => {
        const fresh = addAction();
        const deviceLess = addAction({ deviceId: undefined, processorId: 'new-2' });
        const entries = [
            toEntry(fresh, handleAddYeastProcessor.describe(fresh)),
            toEntry(deviceLess, handleAddYeastProcessor.describe(deviceLess)),
        ];
        expect(verdicts(handleAddYeastProcessor.validateSessionEntry, entries)).toEqual([true, true]);
    });

    it('accepts a restore-branch describe round trip without redoAction', () => {
        const snapshot = filterProcessor();
        const restore = { processor: snapshot, atIndex: 2, grooveAssignments: [] };
        const action = addAction({ processorId: snapshot.id, type: 'filter', name: snapshot.name, restore });
        const described = handleAddYeastProcessor.describe(action);
        expect(described.redoAction).toBeUndefined();
        expect(runValidator(handleAddYeastProcessor.validateSessionEntry, toEntry(action, described))).toBe(true);
    });

    it('accepts a recorded-redo describe capture miss with null inverse and no redo', () => {
        const action = addAction();
        const recordedRedo = { inverseAction: null, isCurrent: () => true };
        const context: HandlerValidationContext = { actions: [action], actionIndex: 0, recordedRedo };
        const described = handleAddYeastProcessor.describe(action, context);
        expect(described.inverseAction).toBeNull();
        expect(runValidator(handleAddYeastProcessor.validateSessionEntry, toEntry(action, described))).toBe(true);
    });

    it('accepts a recorded-redo describe capture hit carrying the recorded inverse', () => {
        seedProcessors([]);
        const action = addAction({ processorId: 're-arp' });
        const expectedProcessor: RemoveAction['payload']['expectedProcessor'] = {
            id: 're-arp',
            type: 'arpeggiator',
            name: 'New Arp',
            bypassed: false,
            params: {},
        };
        const recordedInverse: RemoveAction = {
            type: 'removeYeastProcessor',
            payload: { processorId: 're-arp', expectedIndex: 0, expectedProcessor, deviceId: DEVICE_ID },
        };
        undoHistoryStore.set({
            past: [],
            future: [
                {
                    id: 'future-add',
                    kind: 'action',
                    label: 'Add',
                    timestamp: 1,
                    source: 'manual',
                    action,
                    inverseAction: recordedInverse,
                    redoAction: action,
                },
            ],
        });
        const recordedRedo = { inverseAction: recordedInverse, isCurrent: () => true };
        const context: HandlerValidationContext = { actions: [action], actionIndex: 0, recordedRedo };
        const described = handleAddYeastProcessor.describe(action, context);
        expect(described.inverseAction).toBe(recordedInverse);
        expect(runValidator(handleAddYeastProcessor.validateSessionEntry, toEntry(action, described))).toBe(true);
    });

    it('rejects cross-id, swapped-snapshot and wrong-type fresh-add forgeries', () => {
        const action = addAction();
        const described = handleAddYeastProcessor.describe(action);
        const inverse = described.inverseAction;
        const redo = described.redoAction;
        if (inverse?.type !== 'removeYeastProcessor' || redo?.type !== 'addYeastProcessor') {
            throw new Error('Expected fresh add legs');
        }
        const otherIdInverse: RemoveAction = {
            type: 'removeYeastProcessor',
            payload: { ...inverse.payload, processorId: 'other' },
        };
        const otherSnap = { ...inverse.payload.expectedProcessor, name: 'Other' };
        const wrongSnapInverse: RemoveAction = {
            type: 'removeYeastProcessor',
            payload: { ...inverse.payload, expectedProcessor: otherSnap },
        };
        const crossRedo: AddAction = { type: 'addYeastProcessor', payload: { ...redo.payload, processorId: 'other' } };
        const wrongTypeLeg: AddAction = {
            type: 'addYeastProcessor',
            payload: { processorId: 'new-1', type: 'arpeggiator', name: 'New Arp' },
        };
        const entries = [
            makeEntry(action, otherIdInverse, redo),
            makeEntry(action, wrongSnapInverse, redo),
            makeEntry(action, inverse, crossRedo),
            makeEntry(action, wrongTypeLeg, redo),
        ];
        expect(verdicts(handleAddYeastProcessor.validateSessionEntry, entries)).toEqual([false, false, false, false]);
    });

    it('accepts a fresh-add describe round trip with legacy empty params on the inverse', () => {
        const entry = freshAddEntryWithParams({});
        expect(runValidator(handleAddYeastProcessor.validateSessionEntry, entry)).toBe(true);
    });

    it('rejects fresh-add inverse params carrying non-default values', () => {
        const validator = handleAddYeastProcessor.validateSessionEntry;
        expect(runValidator(validator, freshAddEntryWithParams({ gate: 0.123 }))).toBe(false);
        expect(runValidator(validator, freshAddEntryWithParams({ bogusParam: 1 }))).toBe(false);
    });

    it('rejects restore-branch forgeries with wrong expected fields or extra redo', () => {
        const snapshot = filterProcessor();
        const restore = { processor: snapshot, atIndex: 2, grooveAssignments: [] };
        const action = addAction({ processorId: snapshot.id, type: 'filter', name: snapshot.name, restore });
        const described = handleAddYeastProcessor.describe(action);
        if (described.inverseAction?.type !== 'removeYeastProcessor') {
            throw new Error('Expected remove inverse');
        }
        const inverse = described.inverseAction;
        const wrongIndex: RemoveAction = {
            type: 'removeYeastProcessor',
            payload: { ...inverse.payload, expectedIndex: 0 },
        };
        const flipped = { ...snapshot, bypassed: false };
        const wrongSnap: RemoveAction = {
            type: 'removeYeastProcessor',
            payload: { ...inverse.payload, expectedProcessor: flipped },
        };
        const extraRedo: AddAction = {
            type: 'addYeastProcessor',
            payload: { processorId: snapshot.id, type: 'filter', name: 'Filter' },
        };
        const entries = [
            makeEntry(action, wrongIndex),
            makeEntry(action, wrongSnap),
            makeEntry(action, inverse, extraRedo),
            makeEntry(action, null),
        ];
        expect(verdicts(handleAddYeastProcessor.validateSessionEntry, entries)).toEqual([false, false, false, false]);
    });
});

describe('removeYeastProcessor validateSessionEntry (#9526)', () => {
    it('accepts found-processor and missing-processor describe round trips', () => {
        const found = removeAction();
        const missing = removeAction({ processorId: 'gone', expectedProcessor: { ...filterProcessor(), id: 'gone' } });
        const foundDescribed = handleRemoveYeastProcessor.describe(found);
        const missingDescribed = handleRemoveYeastProcessor.describe(missing);
        expect(missingDescribed.inverseAction).toBeNull();
        expect(missingDescribed.redoAction).toBeDefined();
        const entries = [toEntry(found, foundDescribed), toEntry(missing, missingDescribed)];
        expect(verdicts(handleRemoveYeastProcessor.validateSessionEntry, entries)).toEqual([true, true]);
    });

    it('rejects wrong restore target, atIndex and redo guard forgeries', () => {
        const action = removeAction();
        const described = handleRemoveYeastProcessor.describe(action);
        const redo = described.redoAction;
        if (described.inverseAction?.type !== 'addYeastProcessor' || redo?.type !== 'removeYeastProcessor') {
            throw new Error('Expected remove legs');
        }
        const inverse = described.inverseAction;
        const restore = inverse.payload.restore;
        if (!restore) {
            throw new Error('Expected restore payload');
        }
        const wrongTarget: AddAction = {
            type: 'addYeastProcessor',
            payload: { ...inverse.payload, processorId: 'other' },
        };
        const wrongAt: AddAction = {
            type: 'addYeastProcessor',
            payload: { ...inverse.payload, restore: { ...restore, atIndex: 99 } },
        };
        const wrongRedo: RemoveAction = {
            type: 'removeYeastProcessor',
            payload: { ...redo.payload, expectedProcessor: arpProcessor() },
        };
        const entries = [
            makeEntry(action, wrongTarget, redo),
            makeEntry(action, wrongAt, redo),
            makeEntry(action, inverse, wrongRedo),
        ];
        expect(verdicts(handleRemoveYeastProcessor.validateSessionEntry, entries)).toEqual([false, false, false]);
    });
});

describe('reorderYeastProcessor validateSessionEntry (#9526)', () => {
    it('accepts moving and already-in-place describe round trips', () => {
        const movedPayload = {
            processorId: 'flt-1',
            toIndex: 0,
            expectedOrder: ['arp-1', 'flt-1'],
            deviceId: DEVICE_ID,
        };
        const noopPayload = {
            processorId: 'arp-1',
            toIndex: 0,
            expectedOrder: ['arp-1', 'flt-1'],
            deviceId: DEVICE_ID,
        };
        const moved: ReorderAction = { type: 'reorderYeastProcessor', payload: movedPayload };
        const noop: ReorderAction = { type: 'reorderYeastProcessor', payload: noopPayload };
        const entries = [
            toEntry(moved, handleReorderYeastProcessor.describe(moved)),
            toEntry(noop, handleReorderYeastProcessor.describe(noop)),
        ];
        expect(verdicts(handleReorderYeastProcessor.validateSessionEntry, entries)).toEqual([true, true]);
    });

    it('rejects swapped expectedOrder, null-inverse forgery and wrong toIndex', () => {
        const action: ReorderAction = {
            type: 'reorderYeastProcessor',
            payload: { processorId: 'flt-1', toIndex: 0, expectedOrder: ['arp-1', 'flt-1'], deviceId: DEVICE_ID },
        };
        const described = handleReorderYeastProcessor.describe(action);
        if (
            described.inverseAction?.type !== 'reorderYeastProcessor' ||
            described.redoAction?.type !== 'reorderYeastProcessor'
        ) {
            throw new Error('Expected reorder legs');
        }
        const inverse = described.inverseAction;
        const redo = described.redoAction;
        const wrongOrder: ReorderAction = {
            type: 'reorderYeastProcessor',
            payload: { ...inverse.payload, expectedOrder: ['arp-1', 'flt-1'] },
        };
        const wrongIndex: ReorderAction = { type: 'reorderYeastProcessor', payload: { ...redo.payload, toIndex: 1 } };
        const crossId: ReorderAction = {
            type: 'reorderYeastProcessor',
            payload: { ...inverse.payload, processorId: 'arp-1' },
        };
        const entries = [
            makeEntry(action, wrongOrder, redo),
            makeEntry(action, null, redo),
            makeEntry(action, inverse, wrongIndex),
            makeEntry(action, crossId, redo),
        ];
        expect(verdicts(handleReorderYeastProcessor.validateSessionEntry, entries)).toEqual([
            false,
            false,
            false,
            false,
        ]);
    });
});

describe('setYeastArpPattern validateSessionEntry (#9526)', () => {
    it('accepts changed-pattern and unchanged-pattern describe round trips', () => {
        const changed: ArpAction = { type: 'setYeastArpPattern', payload: arpPayload(patternWithVelocity(10)) };
        const unchanged: ArpAction = { type: 'setYeastArpPattern', payload: arpPayload(createDefaultPattern(8)) };
        const changedDescribed = handleSetYeastArpPattern.describe(changed);
        const unchangedDescribed = handleSetYeastArpPattern.describe(unchanged);
        expect(changedDescribed.inverseAction).not.toBeNull();
        expect(unchangedDescribed.inverseAction).toBeNull();
        expect(unchangedDescribed.redoAction).toBeDefined();
        const entries = [toEntry(changed, changedDescribed), toEntry(unchanged, unchangedDescribed)];
        expect(verdicts(handleSetYeastArpPattern.validateSessionEntry, entries)).toEqual([true, true]);
    });

    it('rejects tampered steps, missing expectedSteps and null-inverse on changed pattern', () => {
        const action: ArpAction = { type: 'setYeastArpPattern', payload: arpPayload(patternWithVelocity(10)) };
        const described = handleSetYeastArpPattern.describe(action);
        if (
            described.inverseAction?.type !== 'setYeastArpPattern' ||
            described.redoAction?.type !== 'setYeastArpPattern'
        ) {
            throw new Error('Expected arp legs');
        }
        const inverse = described.inverseAction;
        const redo = described.redoAction;
        const otherSteps = patternWithVelocity(20);
        const wrongInvSteps: ArpAction = {
            type: 'setYeastArpPattern',
            payload: { ...inverse.payload, steps: otherSteps },
        };
        const wrongRedoExp: ArpAction = {
            type: 'setYeastArpPattern',
            payload: { ...redo.payload, expectedSteps: otherSteps },
        };
        const noGuard: ArpAction = {
            type: 'setYeastArpPattern',
            payload: { ...inverse.payload, expectedSteps: undefined },
        };
        const wrongRedoSteps: ArpAction = {
            type: 'setYeastArpPattern',
            payload: { ...redo.payload, steps: otherSteps },
        };
        const entries = [
            makeEntry(action, wrongInvSteps, redo),
            makeEntry(action, inverse, wrongRedoExp),
            makeEntry(action, noGuard, redo),
            makeEntry(action, null, redo),
            makeEntry(action, inverse, wrongRedoSteps),
        ];
        expect(verdicts(handleSetYeastArpPattern.validateSessionEntry, entries)).toEqual([
            false,
            false,
            false,
            false,
            false,
        ]);
    });
});

describe('setYeastProcessorBypass validateSessionEntry (#9526)', () => {
    it('accepts toggled, equal-value and missing-processor describe round trips', () => {
        const payloads: BypassAction['payload'][] = [
            { processorId: 'flt-1', bypassed: false, expectedBypassed: true, deviceId: DEVICE_ID },
            { processorId: 'flt-1', bypassed: true, expectedBypassed: true, deviceId: DEVICE_ID },
            { processorId: 'gone', bypassed: false, expectedBypassed: true, deviceId: DEVICE_ID },
        ];
        const entries = payloads.map((payload) => {
            const action: BypassAction = { type: 'setYeastProcessorBypass', payload };
            return toEntry(action, handleSetYeastProcessorBypass.describe(action));
        });
        expect(verdicts(handleSetYeastProcessorBypass.validateSessionEntry, entries)).toEqual([true, true, true]);
    });

    it('rejects unguarded or cross-target bypass legs', () => {
        const bypassPayload = { processorId: 'flt-1', bypassed: false, expectedBypassed: true, deviceId: DEVICE_ID };
        const action: BypassAction = { type: 'setYeastProcessorBypass', payload: bypassPayload };
        const described = handleSetYeastProcessorBypass.describe(action);
        if (
            described.inverseAction?.type !== 'setYeastProcessorBypass' ||
            described.redoAction?.type !== 'setYeastProcessorBypass'
        ) {
            throw new Error('Expected bypass legs');
        }
        const inverse = described.inverseAction;
        const redo = described.redoAction;
        const wrongExp: BypassAction = {
            type: 'setYeastProcessorBypass',
            payload: { ...inverse.payload, expectedBypassed: true },
        };
        const wrongRedoVal: BypassAction = {
            type: 'setYeastProcessorBypass',
            payload: { ...redo.payload, bypassed: true },
        };
        const crossTarget: BypassAction = {
            type: 'setYeastProcessorBypass',
            payload: { ...inverse.payload, processorId: 'other' },
        };
        const entries = [
            makeEntry(action, wrongExp, redo),
            makeEntry(action, inverse, wrongRedoVal),
            makeEntry(action, crossTarget, redo),
            makeEntry(action, null, redo),
        ];
        expect(verdicts(handleSetYeastProcessorBypass.validateSessionEntry, entries)).toEqual([
            false,
            false,
            false,
            false,
        ]);
    });
});

describe('setYeastProcessorParam validateSessionEntry (#9526)', () => {
    function paramPayload(value: number): ParamAction['payload'] {
        return { processorId: 'arp-1', paramId: 'gate', value, expectedValue: 0.8, deviceId: DEVICE_ID };
    }

    it('accepts all three describe branches (changed, same value, unset parameter)', () => {
        const payloads: ParamAction['payload'][] = [
            { processorId: 'arp-1', paramId: 'gate', value: 1.2, expectedValue: 0.8, deviceId: DEVICE_ID },
            { processorId: 'arp-1', paramId: 'gate', value: 0.8, expectedValue: 0.8, deviceId: DEVICE_ID },
            { processorId: 'arp-1', paramId: 'unset_param', value: 0.3, deviceId: DEVICE_ID },
        ];
        const described = payloads.map((payload) => {
            const action: ParamAction = { type: 'setYeastProcessorParam', payload };
            return { action, result: handleSetYeastProcessorParam.describe(action) };
        });
        expect(described[0]?.result.inverseAction).not.toBeNull();
        expect(described[1]?.result.inverseAction).toBeNull();
        expect(described[1]?.result.redoAction).toBeDefined();
        expect(described[2]?.result.inverseAction).toBeNull();
        expect(described[2]?.result.redoAction).toBeUndefined();
        const entries = described.map(({ action, result }) => toEntry(action, result));
        expect(verdicts(handleSetYeastProcessorParam.validateSessionEntry, entries)).toEqual([true, true, true]);
    });

    it('rejects mismatched param guards and cross-param legs', () => {
        const action: ParamAction = { type: 'setYeastProcessorParam', payload: paramPayload(1.2) };
        const described = handleSetYeastProcessorParam.describe(action);
        if (
            described.inverseAction?.type !== 'setYeastProcessorParam' ||
            described.redoAction?.type !== 'setYeastProcessorParam'
        ) {
            throw new Error('Expected param legs');
        }
        const inverse = described.inverseAction;
        const redo = described.redoAction;
        const swappedVals: ParamAction = {
            type: 'setYeastProcessorParam',
            payload: { ...inverse.payload, value: 1.2, expectedValue: 0.8 },
        };
        const wrongParam: ParamAction = {
            type: 'setYeastProcessorParam',
            payload: { ...redo.payload, paramId: 'octave' },
        };
        const entries = [
            makeEntry(action, swappedVals, redo),
            makeEntry(action, inverse, wrongParam),
            makeEntry(action, null, redo),
            makeEntry(action, inverse),
        ];
        expect(verdicts(handleSetYeastProcessorParam.validateSessionEntry, entries)).toEqual([
            false,
            false,
            false,
            false,
        ]);
    });

    it('rejects missing redo expectedValue and wrong leg deviceId', () => {
        const action: ParamAction = {
            type: 'setYeastProcessorParam',
            payload: { ...paramPayload(1.2), expectedValue: undefined },
        };
        const described = handleSetYeastProcessorParam.describe(action);
        if (
            described.inverseAction?.type !== 'setYeastProcessorParam' ||
            described.redoAction?.type !== 'setYeastProcessorParam'
        ) {
            throw new Error('Expected param legs');
        }
        const inverse = described.inverseAction;
        const redo = described.redoAction;
        const noRedoGuard: ParamAction = {
            type: 'setYeastProcessorParam',
            payload: { ...redo.payload, expectedValue: undefined },
        };
        const wrongDev: ParamAction = {
            type: 'setYeastProcessorParam',
            payload: { ...inverse.payload, deviceId: 'other' },
        };
        const entries = [makeEntry(action, inverse, noRedoGuard), makeEntry(action, wrongDev, redo)];
        expect(verdicts(handleSetYeastProcessorParam.validateSessionEntry, entries)).toEqual([false, false]);
    });
});

describe('setYeastProcessorParam guarded scalar session entries (#9526)', () => {
    function guardedAction(overrides: Partial<ParamAction['payload']> = {}): ParamAction {
        return {
            type: 'setYeastProcessorParam',
            payload: {
                processorId: 'arp-1',
                paramId: 'gate',
                value: 1.2,
                expectedValuePresent: true,
                expectedValue: 0.8,
                deviceId: DEVICE_ID,
                ...overrides,
            },
        };
    }

    function guardedEntry(action: ParamAction): HandlerSessionActionEntry {
        return toEntry(action, handleSetYeastProcessorParam.describe(action));
    }

    function guardedLegs(action: ParamAction): {
        inverse: ParamAction;
        redo: ParamAction;
    } {
        const described = handleSetYeastProcessorParam.describe(action);
        if (
            described.inverseAction?.type !== 'setYeastProcessorParam' ||
            described.redoAction?.type !== 'setYeastProcessorParam'
        ) {
            throw new Error('Expected guarded inverse and redo legs');
        }
        return { inverse: described.inverseAction, redo: described.redoAction };
    }

    it('accepts describe round trips for set-on-absent, overwrite, delete and null-inverse branches', () => {
        const actions = [
            guardedAction({ paramId: 'swing', value: 0.4, expectedValue: undefined, expectedValuePresent: false }),
            guardedAction({ value: 1.2 }),
            guardedAction({ value: 0.8 }),
            guardedAction({ value: 0, deleteParameter: true }),
            guardedAction({ value: 0.8, deleteParameter: true }),
            guardedAction({
                paramId: 'swing',
                value: 0.4,
                expectedValue: undefined,
                deleteParameter: true,
                expectedValuePresent: false,
            }),
            guardedAction({ paramId: 'swing', value: 0.4, deviceId: undefined, expectedValuePresent: false }),
        ];
        const entries = actions.map(guardedEntry);
        expect(verdicts(handleSetYeastProcessorParam.validateSessionEntry, entries)).toEqual([
            true,
            true,
            true,
            true,
            true,
            true,
            true,
        ]);
    });

    it('describes presence-restoring inverse on set-on-absent and expectedValue-free inverse on delete', () => {
        const absentAction = guardedAction({
            paramId: 'swing',
            value: 0.4,
            expectedValue: undefined,
            expectedValuePresent: false,
        });
        const absentLegs = guardedLegs(absentAction);
        expect(absentLegs.inverse.payload).toEqual({
            processorId: 'arp-1',
            paramId: 'swing',
            value: 0.4,
            expectedValue: 0.4,
            expectedValuePresent: true,
            deleteParameter: true,
            deviceId: DEVICE_ID,
        });
        expect(absentLegs.redo.payload).toEqual({
            processorId: 'arp-1',
            paramId: 'swing',
            value: 0.4,
            expectedValuePresent: false,
            deviceId: DEVICE_ID,
        });

        const deleteAction = guardedAction({ value: 0.8, deleteParameter: true });
        const deleteLegs = guardedLegs(deleteAction);
        expect(deleteLegs.inverse.payload).toEqual({
            processorId: 'arp-1',
            paramId: 'gate',
            value: 0.8,
            expectedValuePresent: false,
            deviceId: DEVICE_ID,
        });
        expect(deleteLegs.redo.payload.deleteParameter).toBe(true);
    });

    it('rejects forged, cross-device and cross-target legs on guarded set-on-absent entries', () => {
        const action = guardedAction({
            paramId: 'swing',
            value: 0.4,
            expectedValue: undefined,
            expectedValuePresent: false,
        });
        const { inverse, redo } = guardedLegs(action);
        const noDeleteFlag: ParamAction = {
            type: 'setYeastProcessorParam',
            payload: { ...inverse.payload, deleteParameter: undefined },
        };
        const wrongPresence: ParamAction = {
            type: 'setYeastProcessorParam',
            payload: { ...inverse.payload, expectedValuePresent: false },
        };
        const wrongDevice: ParamAction = {
            type: 'setYeastProcessorParam',
            payload: { ...inverse.payload, deviceId: 'other-rack' },
        };
        const wrongParam: ParamAction = {
            type: 'setYeastProcessorParam',
            payload: { ...inverse.payload, paramId: 'gate' },
        };
        const redoWithoutPresenceFlag: ParamAction = {
            type: 'setYeastProcessorParam',
            payload: { ...redo.payload, expectedValuePresent: undefined },
        };
        const entries = [
            makeEntry(action, noDeleteFlag, redo),
            makeEntry(action, wrongPresence, redo),
            makeEntry(action, wrongDevice, redo),
            makeEntry(action, wrongParam, redo),
            makeEntry(action, null, redo),
            makeEntry(action, inverse, redoWithoutPresenceFlag),
        ];
        expect(verdicts(handleSetYeastProcessorParam.validateSessionEntry, entries)).toEqual([
            false,
            false,
            false,
            false,
            false,
            false,
        ]);
    });

    it('rejects forged, cross-device and null-inverse forgeries on guarded delete and no-op entries', () => {
        const deleteAction = guardedAction({ value: 0.8, deleteParameter: true });
        const deleteLegs = guardedLegs(deleteAction);
        const invWithExpected: ParamAction = {
            type: 'setYeastProcessorParam',
            payload: { ...deleteLegs.inverse.payload, expectedValue: 0.8 },
        };
        const invWrongPresence: ParamAction = {
            type: 'setYeastProcessorParam',
            payload: { ...deleteLegs.inverse.payload, expectedValuePresent: true },
        };
        const invWrongDevice: ParamAction = {
            type: 'setYeastProcessorParam',
            payload: { ...deleteLegs.inverse.payload, deviceId: 'other-rack' },
        };
        const deleteForgeryAction = guardedAction({ value: 0, deleteParameter: true });
        const deleteForgeryLegs = guardedLegs(deleteForgeryAction);

        const noopAction = guardedAction({ value: 0.8 });
        const noopEntry = guardedEntry(noopAction);
        if (noopEntry.redoAction?.type !== 'setYeastProcessorParam') {
            throw new Error('Expected guarded noop redo');
        }
        const forgedNoopInverse: ParamAction = {
            type: 'setYeastProcessorParam',
            payload: {
                processorId: 'arp-1',
                paramId: 'gate',
                value: 0.8,
                expectedValue: 0.8,
                expectedValuePresent: true,
                deviceId: DEVICE_ID,
            },
        };

        const absentDelete = guardedAction({
            paramId: 'swing',
            value: 0.4,
            deleteParameter: true,
            expectedValue: undefined,
            expectedValuePresent: false,
        });
        const forgedAbsentDeleteInverse: ParamAction = {
            type: 'setYeastProcessorParam',
            payload: {
                processorId: 'arp-1',
                paramId: 'swing',
                value: 0.8,
                expectedValue: 0.4,
                expectedValuePresent: true,
                deviceId: DEVICE_ID,
            },
        };

        const entries = [
            makeEntry(deleteAction, invWithExpected, deleteLegs.redo),
            makeEntry(deleteAction, invWrongPresence, deleteLegs.redo),
            makeEntry(deleteAction, invWrongDevice, deleteLegs.redo),
            makeEntry(deleteAction, null, deleteLegs.redo),
            makeEntry(deleteForgeryAction, null, deleteForgeryLegs.redo),
            makeEntry(noopAction, forgedNoopInverse, noopEntry.redoAction),
            makeEntry(
                absentDelete,
                forgedAbsentDeleteInverse,
                handleSetYeastProcessorParam.describe(absentDelete).redoAction
            ),
        ];
        expect(verdicts(handleSetYeastProcessorParam.validateSessionEntry, entries)).toEqual([
            false,
            false,
            false,
            false,
            false,
            false,
            false,
        ]);
    });
});
