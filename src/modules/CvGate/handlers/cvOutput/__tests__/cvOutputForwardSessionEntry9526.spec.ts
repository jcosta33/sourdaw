import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type AppAction, type HandlerDescribeResult, type HandlerSessionActionEntry } from '#/utils/handlerContract';

import { defaultCvGateState, type CvGateState, type CvOutputChannel } from '../../../stores/cvGate';
import { addCvOutput } from '../../../useCases/cvOutputOperations/addCvOutput';
import { handleAddCvOutput } from '../handleAddCvOutput';

const mocks = vi.hoisted((): { cvGateStore: { value: CvGateState | null } } => ({
    cvGateStore: { value: null },
}));

vi.mock('../../../stores/cvGate', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../stores/cvGate')>();
    return { ...actual, cvGateStore: mocks.cvGateStore };
});
vi.mock('../../../useCases/cvOutputOperations/addCvOutput', () => ({ addCvOutput: vi.fn() }));

type AddAction = Extract<AppAction, { type: 'addCvOutput' }>;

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

function validate(entry: HandlerSessionActionEntry): boolean {
    return handleAddCvOutput.validateSessionEntry?.(entry) === true;
}

function makeOutput(overrides: Partial<CvOutputChannel> = {}): CvOutputChannel {
    return {
        id: 'cv-written',
        name: 'Pitch 1',
        outputChannel: 1,
        type: 'cv-pitch',
        minVoltage: -2,
        maxVoltage: 8,
        value: 0,
        active: true,
        ...overrides,
    };
}

function storeWithOutputs(outputs: CvGateState['outputs']): void {
    mocks.cvGateStore.value = { ...defaultCvGateState, outputs };
}

function describeWritten(action: AddAction, writtenOutput: CvOutputChannel): HandlerSessionActionEntry {
    storeWithOutputs([]);
    const described = handleAddCvOutput.describe(action);
    vi.mocked(addCvOutput).mockImplementationOnce(() => {
        storeWithOutputs([writtenOutput]);
    });
    const result = handleAddCvOutput.execute(action);
    if (!result || result.status !== 'written') {
        throw new Error('Expected addCvOutput write to succeed');
    }
    return toEntry(action, described);
}

describe('addCvOutput validateSessionEntry (#9526)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        storeWithOutputs([]);
    });

    it('accepts a post-write describe round trip with a generated outputId', () => {
        const action: AddAction = { type: 'addCvOutput', payload: { name: 'Pitch 1', channel: 1, type: 'cv-pitch' } };
        const entry = describeWritten(action, makeOutput());
        expect(entry.inverseAction).toMatchObject({ payload: { outputId: 'cv-written' } });
        expect(validate(entry)).toBe(true);
    });

    it('accepts a post-write describe round trip with an explicit outputId', () => {
        const action: AddAction = {
            type: 'addCvOutput',
            payload: { name: 'Gate 1', channel: 0, type: 'gate', outputId: 'gate-1', expectedChannelFree: true },
        };
        const written = makeOutput({
            id: 'gate-1',
            name: 'Gate 1',
            outputChannel: 0,
            type: 'gate',
            minVoltage: 0,
            maxVoltage: 5,
        });
        expect(validate(describeWritten(action, written))).toBe(true);
    });

    it('rejects cross-outputId, swapped expectedOutput and wrong redo guard forgeries', () => {
        const action: AddAction = { type: 'addCvOutput', payload: { name: 'Pitch 1', channel: 1, type: 'cv-pitch' } };
        const valid = describeWritten(action, makeOutput());
        const inverse = valid.inverseAction;
        const redo = valid.redoAction;
        if (inverse?.type !== 'removeCvOutput' || redo?.type !== 'addCvOutput' || !inverse.payload.expectedOutput) {
            throw new Error('Expected written CV output legs');
        }
        const crossInverseId = makeEntry(
            action,
            { type: 'removeCvOutput', payload: { ...inverse.payload, outputId: 'other' } },
            redo
        );
        const crossRedoId = makeEntry(action, inverse, {
            type: 'addCvOutput',
            payload: { ...redo.payload, outputId: 'other' },
        });
        const swappedSnapshot = makeEntry(
            action,
            {
                type: 'removeCvOutput',
                payload: { ...inverse.payload, expectedOutput: { ...inverse.payload.expectedOutput, name: 'Other' } },
            },
            redo
        );
        const wrongSnapshotChannel = makeEntry(
            action,
            {
                type: 'removeCvOutput',
                payload: {
                    ...inverse.payload,
                    expectedOutput: { ...inverse.payload.expectedOutput, outputChannel: 3 },
                },
            },
            redo
        );
        const missingRedoGuard = makeEntry(action, inverse, {
            type: 'addCvOutput',
            payload: { ...redo.payload, expectedChannelFree: undefined },
        });
        const entries = [crossInverseId, crossRedoId, swappedSnapshot, wrongSnapshotChannel, missingRedoGuard];
        expect(entries.map(validate)).toEqual([false, false, false, false, false]);
    });

    it('rejects null or wrong-type legs and forward fields that disagree with the written legs', () => {
        const action: AddAction = { type: 'addCvOutput', payload: { name: 'Pitch 1', channel: 1, type: 'cv-pitch' } };
        const valid = describeWritten(action, makeOutput());
        const inverse = valid.inverseAction;
        const redo = valid.redoAction;
        if (inverse?.type !== 'removeCvOutput' || redo?.type !== 'addCvOutput') {
            throw new Error('Expected written CV output legs');
        }
        const nullInverse = makeEntry(action, null, redo);
        const missingRedo = makeEntry(action, inverse);
        const wrongInverseType = makeEntry(action, { type: 'addCvOutput', payload: action.payload }, redo);
        const tamperedForwardName: AddAction = {
            type: 'addCvOutput',
            payload: { ...action.payload, name: 'Other Name' },
        };
        const wrongForwardEntry = makeEntry(tamperedForwardName, inverse, redo);
        expect([nullInverse, missingRedo, wrongInverseType, wrongForwardEntry].map(validate)).toEqual([
            false,
            false,
            false,
            false,
        ]);
    });
});
