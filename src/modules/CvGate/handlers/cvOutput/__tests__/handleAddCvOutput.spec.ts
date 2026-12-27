import { describe, it, expect, vi, beforeEach } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';

import { type CvGateState, type CvOutputChannel } from '../../../stores/cvGate';
import { addCvOutput } from '../../../useCases/cvOutputOperations/addCvOutput';
import { handleAddCvOutput } from '../handleAddCvOutput';

const mocks = vi.hoisted((): { cvGateStore: { value: { outputs: CvOutputChannel[] } | null } } => ({
    cvGateStore: {
        value: { outputs: [] },
    },
}));

vi.mock('../../../stores/cvGate', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../stores/cvGate')>();
    return {
        ...actual,
        cvGateStore: mocks.cvGateStore,
    };
});
vi.mock('../../../useCases/cvOutputOperations/addCvOutput', () => ({ addCvOutput: vi.fn() }));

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
    mocks.cvGateStore.value = { outputs };
}

describe('handleAddCvOutput', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        storeWithOutputs([]);
    });

    it('declares canReportConflict and canReapplyAfterDivergence only for guarded redos', () => {
        expect(handleAddCvOutput.canReportConflict).toBe(true);
        expect(
            handleAddCvOutput.canReapplyAfterDivergence?.({
                type: 'addCvOutput',
                payload: { name: 'Gate 1', channel: 0, type: 'gate' },
            })
        ).toBe(false);
        expect(
            handleAddCvOutput.canReapplyAfterDivergence?.({
                type: 'addCvOutput',
                payload: { name: 'Gate 1', channel: 0, type: 'gate', outputId: 'cv-1', expectedChannelFree: true },
            })
        ).toBe(true);
        expect(
            handleAddCvOutput.canReapplyAfterDivergence?.({
                type: 'addCvOutput',
                payload: {
                    name: 'Gate 1',
                    channel: Number.NaN,
                    type: 'gate',
                    outputId: 'cv-1',
                    expectedChannelFree: true,
                },
            })
        ).toBe(false);
        expect(
            handleAddCvOutput.canReapplyAfterDivergence?.({
                type: 'addCvOutput',
                payload: { name: 'Gate 1', channel: 0, type: 'invalid', outputId: 'cv-1', expectedChannelFree: true },
            })
        ).toBe(false);
        expect(
            handleAddCvOutput.canReapplyAfterDivergence?.({
                type: 'addCvOutput',
                payload: { name: 'Gate 1', channel: 0, type: 'gate', outputId: '', expectedChannelFree: true },
            })
        ).toBe(false);
    });

    it('forwards name, channel and type to addCvOutput', () => {
        void handleAddCvOutput.execute({
            type: 'addCvOutput',
            payload: { name: 'Gate 1', channel: 0, type: 'gate' },
        });
        expect(addCvOutput).toHaveBeenCalledWith('Gate 1', 0, 'gate');
    });

    it('forwards explicit outputId when present on redo', () => {
        vi.mocked(addCvOutput).mockImplementationOnce(() => {
            storeWithOutputs([
                makeOutput({
                    id: 'cv-redo',
                    name: 'Gate 1',
                    outputChannel: 0,
                    type: 'gate',
                    minVoltage: 0,
                    maxVoltage: 5,
                }),
            ]);
        });
        const result = handleAddCvOutput.execute({
            type: 'addCvOutput',
            payload: { name: 'Gate 1', channel: 0, type: 'gate', outputId: 'cv-redo', expectedChannelFree: true },
        });
        expect(result).toEqual({ status: 'written' });
        expect(addCvOutput).toHaveBeenCalledWith('Gate 1', 0, 'gate', 'cv-redo');
    });

    it('forwards an unvalidated type string unchanged — validation is the use case’s job', () => {
        // The action payload types `type` as a bare `string`; the handler casts
        // it without narrowing. It must pass an unknown value straight through
        // (and not throw) so that addCvOutput can reject it at the root.
        expect(() => {
            void handleAddCvOutput.execute({
                type: 'addCvOutput',
                payload: { name: 'Bogus', channel: 3, type: 'not-a-real-type' },
            });
        }).not.toThrow();
        expect(addCvOutput).toHaveBeenCalledWith('Bogus', 3, 'not-a-real-type');
    });

    it('returns no-write when the store shows no output landed on the channel', () => {
        // The mocked use case writes nothing, so the post-write lookup finds no
        // output on the channel — the invalid-type/no-write refusal shape.
        const result = handleAddCvOutput.execute({
            type: 'addCvOutput',
            payload: { name: 'Gate 2', channel: 4, type: 'gate' },
        });
        expect(result).toEqual({ status: 'no-write' });
        expect(addCvOutput).toHaveBeenCalledWith('Gate 2', 4, 'gate');
    });

    it('returns no-write when the channel or explicit id is already occupied on an unguarded add', () => {
        // A duplicate channel or id makes the use case refuse silently; the pre-existing
        // output must never be mistaken for the added one, or undo would remove it.
        storeWithOutputs([makeOutput({ id: 'cv-existing', outputChannel: 4, type: 'gate' })]);
        expect(
            handleAddCvOutput.execute({
                type: 'addCvOutput',
                payload: { name: 'Gate 2', channel: 4, type: 'gate' },
            })
        ).toEqual({ status: 'no-write' });
        expect(
            handleAddCvOutput.execute({
                type: 'addCvOutput',
                payload: { name: 'Gate 2', channel: 5, type: 'gate', outputId: 'cv-existing' },
            })
        ).toEqual({ status: 'no-write' });
        expect(addCvOutput).toHaveBeenCalledWith('Gate 2', 4, 'gate');
        expect(addCvOutput).toHaveBeenCalledWith('Gate 2', 5, 'gate', 'cv-existing');
    });

    it('preserves an explicit outputId on describe().redoAction', () => {
        const action: Extract<AppAction, { type: 'addCvOutput' }> = {
            type: 'addCvOutput',
            payload: { name: 'Gate 1', channel: 2, type: 'gate', outputId: 'cv-explicit' },
        };
        const described = handleAddCvOutput.describe(action);
        expect(described.redoAction).toEqual({
            type: 'addCvOutput',
            payload: { name: 'Gate 1', channel: 2, type: 'gate', outputId: 'cv-explicit', expectedChannelFree: true },
        });
    });

    it('returns conflict without calling addCvOutput when expectedChannelFree is true and channel, id, or store conflicts', () => {
        storeWithOutputs([makeOutput({ id: 'cv-existing', outputChannel: 4, type: 'gate' })]);
        expect(
            handleAddCvOutput.execute({
                type: 'addCvOutput',
                payload: { name: 'Gate 2', channel: 4, type: 'gate', outputId: 'cv-new', expectedChannelFree: true },
            })
        ).toEqual({ status: 'conflict' });
        expect(
            handleAddCvOutput.execute({
                type: 'addCvOutput',
                payload: {
                    name: 'Gate 2',
                    channel: 5,
                    type: 'gate',
                    outputId: 'cv-existing',
                    expectedChannelFree: true,
                },
            })
        ).toEqual({ status: 'conflict' });

        mocks.cvGateStore.value = null;
        expect(
            handleAddCvOutput.execute({
                type: 'addCvOutput',
                payload: { name: 'Gate 2', channel: 5, type: 'gate', outputId: 'cv-new', expectedChannelFree: true },
            })
        ).toEqual({ status: 'conflict' });
        expect(addCvOutput).not.toHaveBeenCalled();
    });

    it('reports written and fills inverse and redo payloads by reference', () => {
        const action: Extract<AppAction, { type: 'addCvOutput' }> = {
            type: 'addCvOutput',
            payload: { name: 'Pitch 1', channel: 1, type: 'cv-pitch' },
        };
        const described = handleAddCvOutput.describe(action);
        expect(described.label).toBe('Add CV/Gate Output');
        expect(described.inverseAction?.type).toBe('removeCvOutput');
        expect(described.redoAction?.type).toBe('addCvOutput');
        const inversePayload = described.inverseAction?.payload;
        const redoPayload = described.redoAction?.payload;
        expect(inversePayload).toEqual({ outputId: '' });
        expect(redoPayload).toEqual({ name: 'Pitch 1', channel: 1, type: 'cv-pitch', expectedChannelFree: true });

        // The write lands inside the mocked use case call, exactly where the
        // real addCvOutput would commit — after the handler's pre-write capture.
        const writtenOutput = makeOutput();
        vi.mocked(addCvOutput).mockImplementationOnce(() => {
            storeWithOutputs([writtenOutput]);
        });
        expect(handleAddCvOutput.execute(action)).toEqual({ status: 'written' });

        // Same action object → describe hands back the same payload objects, now
        // carrying the written id and full expected output snapshot.
        expect(handleAddCvOutput.describe(action).inverseAction?.payload).toBe(inversePayload);
        expect(handleAddCvOutput.describe(action).redoAction?.payload).toBe(redoPayload);
        expect(inversePayload).toEqual({
            outputId: 'cv-written',
            expectedOutput: {
                name: 'Pitch 1',
                outputChannel: 1,
                type: 'cv-pitch',
                minVoltage: -2,
                maxVoltage: 8,
                value: 0,
                active: true,
            },
        });
        expect(redoPayload).toEqual({
            name: 'Pitch 1',
            channel: 1,
            type: 'cv-pitch',
            outputId: 'cv-written',
            expectedChannelFree: true,
        });
    });
});
