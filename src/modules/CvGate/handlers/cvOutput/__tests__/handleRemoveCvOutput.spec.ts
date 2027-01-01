import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type CvOutputChannel } from '../../../stores/cvGate';
import { removeCvOutput } from '../../../useCases/cvOutputOperations/removeCvOutput';
import { handleRemoveCvOutput } from '../handleRemoveCvOutput';

const mocks = vi.hoisted((): { cvGateStore: { value: { outputs: CvOutputChannel[] } | null } } => ({
    cvGateStore: {
        value: { outputs: [] },
    },
}));

vi.mock('../../../stores/cvGate', () => ({ cvGateStore: mocks.cvGateStore }));
vi.mock('../../../useCases/cvOutputOperations/removeCvOutput', () => ({ removeCvOutput: vi.fn() }));

function makeOutput(overrides: Partial<CvOutputChannel> = {}): CvOutputChannel {
    return {
        id: 'cv-1',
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

function expectedFields(output: CvOutputChannel) {
    return {
        name: output.name,
        outputChannel: output.outputChannel,
        type: output.type,
        minVoltage: output.minVoltage,
        maxVoltage: output.maxVoltage,
        value: output.value,
        active: output.active,
    };
}

describe('handleRemoveCvOutput', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.cvGateStore.value = { outputs: [makeOutput()] };
    });

    it('declares canReportConflict and canReapplyAfterDivergence only when expectedOutput is present', () => {
        expect(handleRemoveCvOutput.canReportConflict).toBe(true);
        expect(
            handleRemoveCvOutput.canReapplyAfterDivergence?.({
                type: 'removeCvOutput',
                payload: { outputId: 'cv-1' },
            })
        ).toBe(false);
        expect(
            handleRemoveCvOutput.canReapplyAfterDivergence?.({
                type: 'removeCvOutput',
                payload: { outputId: 'cv-1', expectedOutput: expectedFields(makeOutput()) },
            })
        ).toBe(true);
    });

    it('conflicts when the store is absent or the target output is already gone', () => {
        mocks.cvGateStore.value = null;
        expect(
            handleRemoveCvOutput.execute({
                type: 'removeCvOutput',
                payload: { outputId: 'cv-1' },
            })
        ).toEqual({ status: 'conflict' });

        mocks.cvGateStore.value = { outputs: [] };
        expect(
            handleRemoveCvOutput.execute({
                type: 'removeCvOutput',
                payload: { outputId: 'cv-1' },
            })
        ).toEqual({ status: 'conflict' });
        expect(removeCvOutput).not.toHaveBeenCalled();
    });

    it.each([
        ['name', { name: 'Edited' }],
        ['outputChannel', { outputChannel: 2 }],
        ['type', { type: 'gate' as const }],
        ['minVoltage', { minVoltage: 0 }],
        ['maxVoltage', { maxVoltage: 5 }],
        ['value', { value: 1.5 }],
        ['negative zero value', { value: -0 }],
        ['active', { active: false }],
    ])('conflicts without removing when expectedOutput diverges on %s', (_field, override) => {
        const expected = expectedFields(makeOutput());
        mocks.cvGateStore.value = { outputs: [makeOutput(override)] };

        expect(
            handleRemoveCvOutput.execute({
                type: 'removeCvOutput',
                payload: { outputId: 'cv-1', expectedOutput: expected },
            })
        ).toEqual({ status: 'conflict' });
        expect(removeCvOutput).not.toHaveBeenCalled();
    });

    it('removes the output when it matches expectedOutput', () => {
        const live = makeOutput();
        mocks.cvGateStore.value = { outputs: [live] };

        expect(
            handleRemoveCvOutput.execute({
                type: 'removeCvOutput',
                payload: { outputId: 'cv-1', expectedOutput: expectedFields(live) },
            })
        ).toEqual({ status: 'written' });
        expect(removeCvOutput).toHaveBeenCalledWith('cv-1');
    });
});
