import { describe, expect, it, vi } from 'vitest';

import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';

import { type YeastProcessorSnapshot } from '../../events/yeastAppActions';
import { defaultStep, type ArpStep } from '../../models/ArpPattern';
import { type YeastState } from '../../stores/yeastStore';
import { handleAddYeastProcessor } from '../addYeastProcessor';
import { handleRemoveYeastProcessor } from '../removeYeastProcessor';
import { handleReorderYeastProcessor } from '../reorderYeastProcessor';
import { handleSetYeastArpPattern } from '../setYeastArpPattern';
import { handleSetYeastProcessorBypass } from '../setYeastProcessorBypass';
import { handleSetYeastProcessorParam } from '../setYeastProcessorParam';

const RACK_A = 'rack-A';
const RACK_B = 'rack-B';

const mocks = vi.hoisted((): { storeValue: { value: YeastState | null } } => ({
    storeValue: { value: null },
}));

vi.mock('../../stores/yeastStore', () => ({
    yeastStore: {
        get value() {
            return mocks.storeValue.value;
        },
        set: vi.fn(),
    },
    setActiveYeastDevice: vi.fn(),
    getActiveYeastDeviceId: () => 'rack-A',
    nonActiveYeastDeviceId: () => null,
    yeastDeviceIdsInProjectOrder: () => ['rack-A'],
    readAllYeastRacks: () => [],
    readAllYeastRackEntries: () => [],
    readYeastRack: () => null,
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

type Validator = ((entry: HandlerSessionActionEntry) => boolean) | undefined;
type AddAction = Extract<AppAction, { type: 'addYeastProcessor' }>;
type RemoveAction = Extract<AppAction, { type: 'removeYeastProcessor' }>;
type ReorderAction = Extract<AppAction, { type: 'reorderYeastProcessor' }>;
type ArpAction = Extract<AppAction, { type: 'setYeastArpPattern' }>;
type BypassAction = Extract<AppAction, { type: 'setYeastProcessorBypass' }>;
type ParamAction = Extract<AppAction, { type: 'setYeastProcessorParam' }>;

const ARP_SNAPSHOT: YeastProcessorSnapshot = {
    id: 'p1',
    type: 'arpeggiator',
    name: 'Arp',
    bypassed: false,
    params: {},
};

function makeEntry(
    action: AppAction,
    inverseAction: AppAction | null,
    redoAction?: AppAction
): HandlerSessionActionEntry {
    return { action, inverseAction, redoAction };
}

function runValidator(validate: Validator, entry: HandlerSessionActionEntry): boolean {
    if (validate === undefined) {
        throw new Error('Expected handler to expose validateSessionEntry');
    }
    return validate(entry);
}

function expectRejected(validate: Validator, entries: readonly HandlerSessionActionEntry[]): void {
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
        expect(runValidator(validate, entry)).toBe(false);
    }
}

function createdRemoveAction(deviceId: string, snapshot: YeastProcessorSnapshot = ARP_SNAPSHOT): RemoveAction {
    return {
        type: 'removeYeastProcessor',
        payload: { processorId: 'p1', expectedProcessor: snapshot, expectedIndex: 0, deviceId },
    };
}

function freshAddAction(deviceId: string): AddAction {
    return {
        type: 'addYeastProcessor',
        payload: { processorId: 'p1', type: 'arpeggiator', name: 'Arp', deviceId },
    };
}

describe('Yeast session entry cross-rack deviceId binding (#9526)', () => {
    it('binds fresh addYeastProcessor inverse and redo legs to the forward rack', () => {
        const action = freshAddAction(RACK_A);
        const inverse = createdRemoveAction(RACK_A);
        const redo = freshAddAction(RACK_A);
        const validate = handleAddYeastProcessor.validateSessionEntry;
        expect(runValidator(validate, makeEntry(action, inverse, redo))).toBe(true);
        expectRejected(validate, [
            makeEntry(action, createdRemoveAction(RACK_B), redo),
            makeEntry(action, createdRemoveAction(RACK_B), freshAddAction(RACK_B)),
            makeEntry(action, inverse, freshAddAction(RACK_B)),
        ]);
    });

    it('preserves legacy empty params capture while refusing non-default non-empty params', () => {
        const action = freshAddAction(RACK_A);
        const validate = handleAddYeastProcessor.validateSessionEntry;
        expect(runValidator(validate, makeEntry(action, createdRemoveAction(RACK_A), freshAddAction(RACK_A)))).toBe(
            true
        );
        const nonDefault: YeastProcessorSnapshot = { ...ARP_SNAPSHOT, params: { cutoff: 0.5 } };
        expect(
            runValidator(validate, makeEntry(action, createdRemoveAction(RACK_A, nonDefault), freshAddAction(RACK_A)))
        ).toBe(false);
    });

    it('binds restore-add and recorded-redo add legs to the forward rack', () => {
        const restoreAdd: AddAction = {
            type: 'addYeastProcessor',
            payload: {
                processorId: 'p1',
                type: 'arpeggiator',
                name: 'Arp',
                restore: { processor: ARP_SNAPSHOT, atIndex: 0 },
                deviceId: RACK_A,
            },
        };
        const validate = handleAddYeastProcessor.validateSessionEntry;
        expect(runValidator(validate, makeEntry(restoreAdd, createdRemoveAction(RACK_A), undefined))).toBe(true);
        expect(runValidator(validate, makeEntry(freshAddAction(RACK_A), createdRemoveAction(RACK_A), undefined))).toBe(
            true
        );
        expectRejected(validate, [
            makeEntry(restoreAdd, createdRemoveAction(RACK_B), undefined),
            makeEntry(freshAddAction(RACK_A), createdRemoveAction(RACK_B), undefined),
        ]);
    });

    it('binds removeYeastProcessor redo on both non-null and null inverse branches', () => {
        const snapshot: YeastProcessorSnapshot = { ...ARP_SNAPSHOT, params: { rate: 1 } };
        const forward: RemoveAction = {
            type: 'removeYeastProcessor',
            payload: { processorId: 'p1', expectedProcessor: snapshot, expectedIndex: 0, deviceId: RACK_A },
        };
        const makeRedo = (deviceId: string): RemoveAction => ({
            type: 'removeYeastProcessor',
            payload: { processorId: 'p1', expectedProcessor: snapshot, expectedIndex: 0, deviceId },
        });
        const makeInverse = (deviceId: string): AddAction => ({
            type: 'addYeastProcessor',
            payload: {
                processorId: 'p1',
                type: 'arpeggiator',
                name: 'Arp',
                restore: { processor: snapshot, atIndex: 0 },
                deviceId,
            },
        });
        const validate = handleRemoveYeastProcessor.validateSessionEntry;
        expect(runValidator(validate, makeEntry(forward, makeInverse(RACK_A), makeRedo(RACK_A)))).toBe(true);
        expect(runValidator(validate, makeEntry(forward, null, makeRedo(RACK_A)))).toBe(true);
        expectRejected(validate, [
            makeEntry(forward, makeInverse(RACK_B), makeRedo(RACK_B)),
            makeEntry(forward, makeInverse(RACK_B), makeRedo(RACK_A)),
            makeEntry(forward, makeInverse(RACK_A), makeRedo(RACK_B)),
            makeEntry(forward, null, makeRedo(RACK_B)),
        ]);
    });

    it('binds reorderYeastProcessor legs and null-inverse redo to the forward rack', () => {
        const forward: ReorderAction = {
            type: 'reorderYeastProcessor',
            payload: { processorId: 'p1', toIndex: 2, expectedOrder: ['p2', 'p1', 'p3'], deviceId: RACK_A },
        };
        const makeRedo = (deviceId: string, order = ['p2', 'p1', 'p3'], toIndex = 2): ReorderAction => ({
            type: 'reorderYeastProcessor',
            payload: { processorId: 'p1', toIndex, expectedOrder: order, deviceId },
        });
        const makeInverse = (deviceId: string): ReorderAction => ({
            type: 'reorderYeastProcessor',
            payload: { processorId: 'p1', toIndex: 1, expectedOrder: ['p2', 'p3', 'p1'], deviceId },
        });
        const validate = handleReorderYeastProcessor.validateSessionEntry;
        expect(runValidator(validate, makeEntry(forward, makeInverse(RACK_A), makeRedo(RACK_A)))).toBe(true);
        const unmoved: ReorderAction = {
            type: 'reorderYeastProcessor',
            payload: { processorId: 'p1', toIndex: 1, expectedOrder: ['p2', 'p1'], deviceId: RACK_A },
        };
        expect(runValidator(validate, makeEntry(unmoved, null, makeRedo(RACK_A, ['p2', 'p1'], 1)))).toBe(true);
        expectRejected(validate, [
            makeEntry(forward, makeInverse(RACK_B), makeRedo(RACK_B)),
            makeEntry(forward, makeInverse(RACK_B), makeRedo(RACK_A)),
            makeEntry(forward, makeInverse(RACK_A), makeRedo(RACK_B)),
            makeEntry(unmoved, null, makeRedo(RACK_B, ['p2', 'p1'], 1)),
        ]);
    });

    it('binds setYeastArpPattern legs and null-inverse redo to the forward rack', () => {
        const previousSteps: ArpStep[] = [defaultStep(), defaultStep()];
        const steps: ArpStep[] = [{ ...defaultStep(), velocity: 80 }, defaultStep()];
        const forward: ArpAction = {
            type: 'setYeastArpPattern',
            payload: { processorId: 'p1', steps, deviceId: RACK_A },
        };
        const makeRedo = (deviceId: string, expected = previousSteps): ArpAction => ({
            type: 'setYeastArpPattern',
            payload: { processorId: 'p1', steps, expectedSteps: expected, deviceId },
        });
        const makeInverse = (deviceId: string): ArpAction => ({
            type: 'setYeastArpPattern',
            payload: { processorId: 'p1', steps: previousSteps, expectedSteps: steps, deviceId },
        });
        const validate = handleSetYeastArpPattern.validateSessionEntry;
        expect(runValidator(validate, makeEntry(forward, makeInverse(RACK_A), makeRedo(RACK_A)))).toBe(true);
        const sameForward: ArpAction = {
            type: 'setYeastArpPattern',
            payload: { processorId: 'p1', steps: previousSteps, deviceId: RACK_A },
        };
        const sameRedo = (deviceId: string): ArpAction => ({
            type: 'setYeastArpPattern',
            payload: { processorId: 'p1', steps: previousSteps, expectedSteps: previousSteps, deviceId },
        });
        expect(runValidator(validate, makeEntry(sameForward, null, sameRedo(RACK_A)))).toBe(true);
        expectRejected(validate, [
            makeEntry(forward, makeInverse(RACK_B), makeRedo(RACK_B)),
            makeEntry(forward, makeInverse(RACK_B), makeRedo(RACK_A)),
            makeEntry(forward, makeInverse(RACK_A), makeRedo(RACK_B)),
            makeEntry(sameForward, null, sameRedo(RACK_B)),
        ]);
    });

    it('binds all three setYeastProcessorBypass legs to one rack', () => {
        const forward: BypassAction = {
            type: 'setYeastProcessorBypass',
            payload: { processorId: 'p1', bypassed: true, expectedBypassed: false, deviceId: RACK_A },
        };
        const makeInverse = (deviceId: string): BypassAction => ({
            type: 'setYeastProcessorBypass',
            payload: { processorId: 'p1', bypassed: false, expectedBypassed: true, deviceId },
        });
        const makeRedo = (deviceId: string): BypassAction => ({
            type: 'setYeastProcessorBypass',
            payload: { processorId: 'p1', bypassed: true, expectedBypassed: false, deviceId },
        });
        const validate = handleSetYeastProcessorBypass.validateSessionEntry;
        expect(runValidator(validate, makeEntry(forward, makeInverse(RACK_A), makeRedo(RACK_A)))).toBe(true);
        expectRejected(validate, [
            makeEntry(forward, makeInverse(RACK_B), makeRedo(RACK_B)),
            makeEntry(forward, makeInverse(RACK_B), makeRedo(RACK_A)),
            makeEntry(forward, makeInverse(RACK_A), makeRedo(RACK_B)),
        ]);
    });

    it('binds setYeastProcessorParam legs and null-inverse redo to the forward rack', () => {
        const forward: ParamAction = {
            type: 'setYeastProcessorParam',
            payload: { processorId: 'p1', paramId: 'gate', value: 1.2, deviceId: RACK_A },
        };
        const makeRedo = (deviceId: string, expectedValue = 0.8, value = 1.2): ParamAction => ({
            type: 'setYeastProcessorParam',
            payload: { processorId: 'p1', paramId: 'gate', value, expectedValue, deviceId },
        });
        const makeInverse = (deviceId: string): ParamAction => ({
            type: 'setYeastProcessorParam',
            payload: { processorId: 'p1', paramId: 'gate', value: 0.8, expectedValue: 1.2, deviceId },
        });
        const validate = handleSetYeastProcessorParam.validateSessionEntry;
        expect(runValidator(validate, makeEntry(forward, makeInverse(RACK_A), makeRedo(RACK_A)))).toBe(true);
        const sameForward: ParamAction = {
            type: 'setYeastProcessorParam',
            payload: { processorId: 'p1', paramId: 'gate', value: 0.8, deviceId: RACK_A },
        };
        expect(runValidator(validate, makeEntry(sameForward, null, makeRedo(RACK_A, 0.8, 0.8)))).toBe(true);
        expectRejected(validate, [
            makeEntry(forward, makeInverse(RACK_B), makeRedo(RACK_B)),
            makeEntry(forward, makeInverse(RACK_B), makeRedo(RACK_A)),
            makeEntry(forward, makeInverse(RACK_A), makeRedo(RACK_B)),
            makeEntry(sameForward, null, makeRedo(RACK_B, 0.8, 0.8)),
        ]);
    });
});
