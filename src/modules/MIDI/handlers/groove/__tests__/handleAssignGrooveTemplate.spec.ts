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

import { assignGrooveTemplate } from '../../../useCases/grooveTemplates/assignGrooveTemplate';
import { canonicalizeGrooveTemplateAssignment } from '../../../useCases/grooveTemplates/canonicalizeGrooveTemplateAssignment';
import { getGrooveAssignment } from '../../../useCases/grooveTemplates/getGrooveAssignment';
import { handleAssignGrooveTemplate } from '../handleAssignGrooveTemplate';

const mockedAssign = vi.mocked(assignGrooveTemplate);
const mockedCanonicalize = vi.mocked(canonicalizeGrooveTemplateAssignment);
const mockedGetAssignment = vi.mocked(getGrooveAssignment);

const payload = { consumerType: 'clip' as const, consumerId: 'c1', templateId: 'g1', amount: 1 };
const action = { type: 'assignGrooveTemplate' as const, payload };

beforeEach(() => {
    vi.clearAllMocks();
});

describe('handleAssignGrooveTemplate — execute', () => {
    it('calls assignGrooveTemplate with payload', async () => {
        mockedAssign.mockReturnValue({
            ok: true,
            status: 'written',
            assignment: { consumerType: 'clip', consumerId: 'c1', templateId: 'g1', amount: 1 },
        });
        await handleAssignGrooveTemplate.execute(action);
        expect(mockedAssign).toHaveBeenCalledWith(payload);
    });

    it('throws when assignment rejected', () => {
        mockedAssign.mockReturnValue({ ok: false, error: { code: 'missing-template', templateId: 'missing' } });
        expect(() => handleAssignGrooveTemplate.execute(action)).toThrow(/Groove assignment rejected/);
    });
});

describe('handleAssignGrooveTemplate — isNoop', () => {
    it('returns true when canonical matches current', () => {
        const assignment = { consumerType: 'clip' as const, consumerId: 'c1', templateId: 'g1', amount: 1 };
        mockedCanonicalize.mockReturnValue(assignment);
        mockedGetAssignment.mockReturnValue(assignment);
        expect(handleAssignGrooveTemplate.isNoop!(action)).toBe(true);
    });

    it('returns false when canonical is null', () => {
        mockedCanonicalize.mockReturnValue(null);
        mockedGetAssignment.mockReturnValue(undefined);
        expect(handleAssignGrooveTemplate.isNoop!(action)).toBe(false);
    });

    it('returns true for an unassigned clip assigning groove-straight', () => {
        const straightAction = {
            type: 'assignGrooveTemplate' as const,
            payload: { consumerType: 'clip' as const, consumerId: 'c1', templateId: 'groove-straight', amount: 0.5 },
        };
        mockedCanonicalize.mockReturnValue(straightAction.payload);
        mockedGetAssignment.mockReturnValue(undefined);
        expect(handleAssignGrooveTemplate.isNoop!(straightAction)).toBe(true);
    });

    it('returns true for a clip already assigned groove-straight at a different amount', () => {
        const straightAction = {
            type: 'assignGrooveTemplate' as const,
            payload: { consumerType: 'clip' as const, consumerId: 'c1', templateId: 'groove-straight', amount: 0.5 },
        };
        mockedCanonicalize.mockReturnValue(straightAction.payload);
        mockedGetAssignment.mockReturnValue({
            consumerType: 'clip',
            consumerId: 'c1',
            templateId: 'groove-straight',
            amount: 1,
        });
        expect(handleAssignGrooveTemplate.isNoop!(straightAction)).toBe(true);
    });

    it.each(['yeast-processor', 'toaster-pattern'] as const)(
        'returns false for unassigned non-clip consumer %s assigning groove-straight',
        (consumerType) => {
            const straightAction = {
                type: 'assignGrooveTemplate' as const,
                payload: { consumerType, consumerId: 'consumer-1', templateId: 'groove-straight', amount: 0.5 },
            };
            mockedCanonicalize.mockReturnValue(straightAction.payload);
            mockedGetAssignment.mockReturnValue(undefined);
            expect(handleAssignGrooveTemplate.isNoop!(straightAction)).toBe(false);
        }
    );
});

describe('handleAssignGrooveTemplate — describe', () => {
    it('returns label and inverse restoreGrooveAssignment', () => {
        mockedCanonicalize.mockReturnValue({
            consumerType: 'clip',
            consumerId: 'c1',
            templateId: 'g1',
            amount: 1,
        });
        mockedGetAssignment.mockReturnValue(undefined);
        const result = handleAssignGrooveTemplate.describe(action);
        expect(result.label).toBe('Assign groove template');
        expect(result.inverseAction?.type).toBe('restoreGrooveAssignment');
    });

    it('returns null inverse when canonical is null', () => {
        mockedCanonicalize.mockReturnValue(null);
        const result = handleAssignGrooveTemplate.describe(action);
        expect(result.inverseAction).toBeNull();
    });
});
