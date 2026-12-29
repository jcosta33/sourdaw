import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../useCases/grooveTemplates/assignGrooveTemplate', () => ({
    assignGrooveTemplate: vi.fn(),
}));

vi.mock('../../../useCases/grooveTemplates/canonicalizeGrooveTemplateAssignment', () => ({
    canonicalizeGrooveTemplateAssignment: vi.fn(),
}));

vi.mock('../../../useCases/grooveTemplates/getGrooveAssignment', () => ({
    getGrooveAssignment: vi.fn(),
}));

import { defaultGrooveTemplateState, grooveTemplateStore } from '../../../stores/grooveTemplateStore';
import { assignGrooveTemplate } from '../../../useCases/grooveTemplates/assignGrooveTemplate';
import { canonicalizeGrooveTemplateAssignment } from '../../../useCases/grooveTemplates/canonicalizeGrooveTemplateAssignment';
import { createGrooveTemplate } from '../../../useCases/grooveTemplates/createGrooveTemplate';
import { getGrooveAssignment } from '../../../useCases/grooveTemplates/getGrooveAssignment';
import { handleApplyGroove } from '../handleApplyGroove';

const mockedAssign = vi.mocked(assignGrooveTemplate);
const mockedCanonicalize = vi.mocked(canonicalizeGrooveTemplateAssignment);
const mockedGetAssignment = vi.mocked(getGrooveAssignment);

const baseAction = {
    type: 'applyGroove' as const,
    payload: { clipId: 'c1', grooveId: 'g1', amount: 0.8 },
};

beforeEach(() => {
    vi.clearAllMocks();
});

describe('handleApplyGroove — execute', () => {
    it('calls assignGrooveTemplate with the correct input', async () => {
        mockedAssign.mockReturnValue({
            ok: true,
            status: 'written',
            assignment: { consumerType: 'clip', consumerId: 'c1', templateId: 'g1', amount: 1 },
        });
        await handleApplyGroove.execute(baseAction);
        expect(mockedAssign).toHaveBeenCalledTimes(1);
        const arg = mockedAssign.mock.calls[0]?.[0];
        expect(arg).toEqual({ consumerType: 'clip', consumerId: 'c1', templateId: 'g1', amount: 0.8 });
    });

    it('throws when assignment is rejected', () => {
        mockedAssign.mockReturnValue({ ok: false, error: { code: 'missing-template', templateId: 'missing' } });
        expect(() => handleApplyGroove.execute(baseAction)).toThrow(/Groove assignment rejected/);
    });

    it('defaults amount to 1 when not provided', async () => {
        mockedAssign.mockReturnValue({
            ok: true,
            status: 'written',
            assignment: { consumerType: 'clip', consumerId: 'c1', templateId: 'g1', amount: 1 },
        });
        await handleApplyGroove.execute({ type: 'applyGroove', payload: { clipId: 'c1', grooveId: 'g1' } });
        const arg = mockedAssign.mock.calls[0]?.[0];
        expect(arg?.amount).toBe(1);
    });
});

describe('handleApplyGroove — isNoop', () => {
    it('returns true when canonical matches current', () => {
        const assignment = { consumerType: 'clip' as const, consumerId: 'c1', templateId: 'g1', amount: 0.8 };
        mockedCanonicalize.mockReturnValue(assignment);
        mockedGetAssignment.mockReturnValue(assignment);
        expect(handleApplyGroove.isNoop!(baseAction)).toBe(true);
    });

    it('returns false when canonical is null', () => {
        mockedCanonicalize.mockReturnValue(null);
        mockedGetAssignment.mockReturnValue(undefined);
        expect(handleApplyGroove.isNoop!(baseAction)).toBe(false);
    });

    it('returns false when current differs from canonical', () => {
        mockedCanonicalize.mockReturnValue({
            consumerType: 'clip',
            consumerId: 'c1',
            templateId: 'g1',
            amount: 0.8,
        });
        mockedGetAssignment.mockReturnValue({
            consumerType: 'clip',
            consumerId: 'c1',
            templateId: 'g2',
            amount: 0.5,
        });
        expect(handleApplyGroove.isNoop!(baseAction)).toBe(false);
    });

    it.each([0.5, 1])('returns true when clip has no assignment and action assigns groove-straight at %s', (amount) => {
        mockedCanonicalize.mockReturnValue({
            consumerType: 'clip',
            consumerId: 'c1',
            templateId: 'groove-straight',
            amount,
        });
        mockedGetAssignment.mockReturnValue(undefined);
        expect(
            handleApplyGroove.isNoop!({
                type: 'applyGroove',
                payload: { clipId: 'c1', grooveId: 'groove-straight', amount },
            })
        ).toBe(true);
    });

    it('returns true when clip already has groove-straight at a different amount', () => {
        mockedCanonicalize.mockReturnValue({
            consumerType: 'clip',
            consumerId: 'c1',
            templateId: 'groove-straight',
            amount: 0.5,
        });
        mockedGetAssignment.mockReturnValue({
            consumerType: 'clip',
            consumerId: 'c1',
            templateId: 'groove-straight',
            amount: 1,
        });
        expect(
            handleApplyGroove.isNoop!({
                type: 'applyGroove',
                payload: { clipId: 'c1', grooveId: 'groove-straight', amount: 0.5 },
            })
        ).toBe(true);
    });

    it('returns false when clip has a non-straight groove and action assigns groove-straight', () => {
        mockedCanonicalize.mockReturnValue({
            consumerType: 'clip',
            consumerId: 'c1',
            templateId: 'groove-straight',
            amount: 0.5,
        });
        mockedGetAssignment.mockReturnValue({
            consumerType: 'clip',
            consumerId: 'c1',
            templateId: 'g2',
            amount: 0.5,
        });
        expect(
            handleApplyGroove.isNoop!({
                type: 'applyGroove',
                payload: { clipId: 'c1', grooveId: 'groove-straight', amount: 0.5 },
            })
        ).toBe(false);
    });

    it('returns false when clip has no assignment and action assigns a non-straight groove', () => {
        mockedCanonicalize.mockReturnValue({
            consumerType: 'clip',
            consumerId: 'c1',
            templateId: 'g1',
            amount: 0.8,
        });
        mockedGetAssignment.mockReturnValue(undefined);
        expect(handleApplyGroove.isNoop!(baseAction)).toBe(false);
    });
});

describe('handleApplyGroove — describe', () => {
    const pocket = {
        id: 'g1',
        name: 'Verse pocket',
        subdivision: '1/16' as const,
        slots: [{ index: 1, timingOffset: 0.1, dynamicsOffset: 0 }],
        provenance: { type: 'user' as const, sourceId: 'verse' },
    };

    beforeEach(() => {
        grooveTemplateStore.set(structuredClone(defaultGrooveTemplateState));
        mockedCanonicalize.mockReturnValue({ consumerType: 'clip', consumerId: 'c1', templateId: 'g1', amount: 0.8 });
        mockedGetAssignment.mockReturnValue(undefined);
    });

    it('names the groove in the label', () => {
        createGrooveTemplate(pocket);

        expect(handleApplyGroove.describe(baseAction).label).toBe('Assign groove "Verse pocket"');
    });

    it('names a groove an earlier action of the batch creates', () => {
        const actions = [{ type: 'createGrooveTemplate' as const, payload: pocket }, baseAction];

        const result = handleApplyGroove.describe(baseAction, { actions, actionIndex: 1 });

        expect(result.label).toBe('Assign groove "Verse pocket"');
    });

    it('keeps the id when the pool holds no such template', () => {
        expect(handleApplyGroove.describe(baseAction).label).toBe('Assign groove "g1"');
    });

    it('returns inverse restoreGrooveAssignment when canonical is valid', () => {
        mockedCanonicalize.mockReturnValue({
            consumerType: 'clip',
            consumerId: 'c1',
            templateId: 'g1',
            amount: 0.8,
        });
        mockedGetAssignment.mockReturnValue(undefined);
        const result = handleApplyGroove.describe(baseAction);
        expect(result.inverseAction?.type).toBe('restoreGrooveAssignment');
        const payload = (
            result.inverseAction as {
                payload: { consumerType: string; consumerId: string; assignment: unknown; expectedAssignment: unknown };
            }
        ).payload;
        expect(payload.consumerType).toBe('clip');
        expect(payload.consumerId).toBe('c1');
    });

    it('returns null inverse when canonical is null', () => {
        mockedCanonicalize.mockReturnValue(null);
        const result = handleApplyGroove.describe(baseAction);
        expect(result.inverseAction).toBeNull();
    });
});
