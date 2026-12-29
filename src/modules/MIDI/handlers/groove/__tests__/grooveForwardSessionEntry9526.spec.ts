import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type AppAction, type HandlerDescribeResult, type HandlerSessionActionEntry } from '#/utils/handlerContract';

vi.mock('../../../useCases/grooveTemplates/assignGrooveTemplate', () => ({
    assignGrooveTemplate: vi.fn(),
}));
vi.mock('../../../useCases/grooveTemplates/canonicalizeGrooveTemplateAssignment', () => ({
    canonicalizeGrooveTemplateAssignment: vi.fn(),
}));
vi.mock('../../../useCases/grooveTemplates/getGrooveAssignment', () => ({
    getGrooveAssignment: vi.fn(),
}));
vi.mock('../../../useCases/grooveTemplates/renameGrooveTemplate', () => ({
    renameGrooveTemplate: vi.fn(),
}));
vi.mock('../../../useCases/grooveTemplates/resolveGrooveTemplateRename', () => ({
    resolveGrooveTemplateRename: vi.fn(),
}));

import { type GrooveTemplate } from '../../../models/GrooveTemplate';
import { type GrooveTemplateAssignment } from '../../../models/GrooveTemplateState';
import { canonicalizeGrooveTemplateAssignment } from '../../../useCases/grooveTemplates/canonicalizeGrooveTemplateAssignment';
import { getGrooveAssignment } from '../../../useCases/grooveTemplates/getGrooveAssignment';
import { resolveGrooveTemplateRename } from '../../../useCases/grooveTemplates/resolveGrooveTemplateRename';
import { handleAssignGrooveTemplate } from '../handleAssignGrooveTemplate';
import { handleRenameGrooveTemplate } from '../handleRenameGrooveTemplate';

type AssignAction = Extract<AppAction, { type: 'assignGrooveTemplate' }>;
type RestoreAssignmentAction = Extract<AppAction, { type: 'restoreGrooveAssignment' }>;
type RenameAction = Extract<AppAction, { type: 'renameGrooveTemplate' }>;
type RestoreNameAction = Extract<AppAction, { type: 'restoreGrooveTemplateName' }>;

const mockedCanonicalize = vi.mocked(canonicalizeGrooveTemplateAssignment);
const mockedGetAssignment = vi.mocked(getGrooveAssignment);
const mockedResolveRename = vi.mocked(resolveGrooveTemplateRename);

const canonicalAssignment: GrooveTemplateAssignment = {
    consumerType: 'clip',
    consumerId: 'c1',
    templateId: 'g-canonical',
    amount: 0.5,
};
const priorAssignment: GrooveTemplateAssignment = {
    consumerType: 'clip',
    consumerId: 'c1',
    templateId: 'g-old',
    amount: 1,
};

const template: GrooveTemplate = {
    id: 'g1',
    name: 'Old Name',
    schemaVersion: 1,
    subdivision: '1/16',
    slots: [],
    provenance: { type: 'user', sourceId: 'manual' },
};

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

function validateAssign(entry: HandlerSessionActionEntry): boolean {
    return handleAssignGrooveTemplate.validateSessionEntry?.(entry) === true;
}

function validateRename(entry: HandlerSessionActionEntry): boolean {
    return handleRenameGrooveTemplate.validateSessionEntry?.(entry) === true;
}

function makeAssignAction(overrides: Partial<AssignAction['payload']> = {}): AssignAction {
    return {
        type: 'assignGrooveTemplate',
        payload: { consumerType: 'clip', consumerId: 'c1', templateId: 'g-alias', amount: 0.50001, ...overrides },
    };
}

beforeEach(() => {
    vi.clearAllMocks();
});

describe('assignGrooveTemplate validateSessionEntry (#9526)', () => {
    it('accepts canonical describe round trips with a prior assignment and with none', () => {
        mockedCanonicalize.mockReturnValue(canonicalAssignment);
        const action = makeAssignAction();
        mockedGetAssignment.mockReturnValue(priorAssignment);
        const withPrior = handleAssignGrooveTemplate.describe(action);
        mockedGetAssignment.mockReturnValue(undefined);
        const withoutPrior = handleAssignGrooveTemplate.describe(action);
        expect(withoutPrior.inverseAction).toMatchObject({ payload: { assignment: null } });
        const withPriorEntry = toEntry(action, withPrior);
        const entries = [withPriorEntry, toEntry(action, withoutPrior)];
        expect(entries.map(validateAssign)).toEqual([true, true]);
        expect(validateAssign(structuredClone(withPriorEntry))).toBe(true);
    });

    it('accepts the non-canonical describe branch with null inverse and undefined redo', () => {
        mockedCanonicalize.mockReturnValue(null);
        const action = makeAssignAction({ consumerId: ' padded ' });
        const described = handleAssignGrooveTemplate.describe(action);
        expect(described.inverseAction).toBeNull();
        expect(described.redoAction).toBeUndefined();
        expect(validateAssign(toEntry(action, described))).toBe(true);
    });

    it('rejects cross-target, swapped-prior and mismatched-canonical canonical-branch forgeries', () => {
        mockedCanonicalize.mockReturnValue(canonicalAssignment);
        mockedGetAssignment.mockReturnValue(priorAssignment);
        const action = makeAssignAction();
        const described = handleAssignGrooveTemplate.describe(action);
        if (
            described.inverseAction?.type !== 'restoreGrooveAssignment' ||
            described.redoAction?.type !== 'assignGrooveTemplate'
        ) {
            throw new Error('Expected assign groove legs');
        }
        const inverse = described.inverseAction;
        const redo = described.redoAction;
        const crossConsumer = makeEntry(
            action,
            { type: 'restoreGrooveAssignment', payload: { ...inverse.payload, consumerId: 'c2' } },
            redo
        );
        const swappedPrior = makeEntry(action, inverse, {
            type: 'assignGrooveTemplate',
            payload: { ...redo.payload, expectedAssignment: null },
        });
        const wrongCanonicalTemplate = makeEntry(action, inverse, {
            type: 'assignGrooveTemplate',
            payload: { ...redo.payload, templateId: 'other-template' },
        });
        const wrongCanonicalAmount = makeEntry(action, inverse, {
            type: 'assignGrooveTemplate',
            payload: { ...redo.payload, amount: 0.9 },
        });
        const wrongExpectedAssignment = makeEntry(
            action,
            { type: 'restoreGrooveAssignment', payload: { ...inverse.payload, expectedAssignment: undefined } },
            redo
        );
        const mismatchedPriorTarget = makeEntry(
            action,
            {
                type: 'restoreGrooveAssignment',
                payload: { ...inverse.payload, assignment: { ...priorAssignment, consumerId: 'other' } },
            },
            redo
        );
        const missingRedo = makeEntry(action, inverse);
        const nullInverse = makeEntry(action, null, redo);
        const wrongInverseType: RestoreAssignmentAction = {
            type: 'restoreGrooveAssignment',
            payload: { ...inverse.payload, consumerType: 'yeast-processor' },
        };
        const entries = [
            crossConsumer,
            swappedPrior,
            wrongCanonicalTemplate,
            wrongCanonicalAmount,
            wrongExpectedAssignment,
            mismatchedPriorTarget,
            missingRedo,
            nullInverse,
            makeEntry(action, wrongInverseType, redo),
        ];
        expect(entries.map(validateAssign)).toEqual([false, false, false, false, false, false, false, false, false]);
    });

    it('rejects forged non-null legs on a non-canonical input and forged null legs on canonical input', () => {
        const action = makeAssignAction();
        mockedCanonicalize.mockReturnValue(null);
        const forgedInverse: RestoreAssignmentAction = {
            type: 'restoreGrooveAssignment',
            payload: {
                consumerType: 'clip',
                consumerId: 'c1',
                assignment: null,
                expectedAssignment: canonicalAssignment,
            },
        };
        const forgedNonCanonical = makeEntry(action, forgedInverse, {
            type: 'assignGrooveTemplate',
            payload: { consumerType: 'clip', consumerId: 'c1', templateId: 'g-canonical', amount: 0.5 },
        });
        expect(validateAssign(forgedNonCanonical)).toBe(false);

        mockedCanonicalize.mockReturnValue(canonicalAssignment);
        mockedGetAssignment.mockReturnValue(undefined);
        const canonicalDescribed = handleAssignGrooveTemplate.describe(action);
        expect(validateAssign(toEntry(action, canonicalDescribed))).toBe(true);
    });
});

describe('renameGrooveTemplate validateSessionEntry (#9526)', () => {
    const action: RenameAction = { type: 'renameGrooveTemplate', payload: { templateId: 'g1', name: 'New Name' } };

    it('accepts resolved describe round trips including deduplicated nextName and equal names', () => {
        mockedResolveRename.mockReturnValue({ current: template, nextName: 'New Name (2)' });
        const deduped = handleRenameGrooveTemplate.describe(action);
        mockedResolveRename.mockReturnValue({ current: template, nextName: 'Old Name' });
        const sameName = handleRenameGrooveTemplate.describe(action);
        const dedupedEntry = toEntry(action, deduped);
        const entries = [dedupedEntry, toEntry(action, sameName)];
        expect(entries.map(validateRename)).toEqual([true, true]);
        expect(validateRename(structuredClone(dedupedEntry))).toBe(true);
    });

    it('accepts unresolved describe round trip with null inverse and undefined redo', () => {
        mockedResolveRename.mockReturnValue(null);
        const described = handleRenameGrooveTemplate.describe(action);
        expect(described.redoAction).toBeUndefined();
        expect(validateRename(toEntry(action, described))).toBe(true);
        const withForgedRedo = makeEntry(action, null, {
            type: 'renameGrooveTemplate',
            payload: structuredClone(action.payload),
        });
        expect(validateRename(withForgedRedo)).toBe(false);
    });

    it('rejects swapped names, cross-template legs and missing redo forgeries', () => {
        mockedResolveRename.mockReturnValue({ current: template, nextName: 'New Name' });
        const described = handleRenameGrooveTemplate.describe(action);
        if (
            described.inverseAction?.type !== 'restoreGrooveTemplateName' ||
            described.redoAction?.type !== 'renameGrooveTemplate'
        ) {
            throw new Error('Expected rename groove legs');
        }
        const inverse = described.inverseAction;
        const redo = described.redoAction;
        const crossTemplateInverse = makeEntry(
            action,
            { type: 'restoreGrooveTemplateName', payload: { ...inverse.payload, templateId: 'g2' } },
            redo
        );
        const crossTemplateRedo = makeEntry(action, inverse, {
            type: 'renameGrooveTemplate',
            payload: { ...redo.payload, templateId: 'g2' },
        });
        const swappedExpectedName = makeEntry(
            action,
            { type: 'restoreGrooveTemplateName', payload: { ...inverse.payload, expectedName: 'Old Name' } },
            redo
        );
        const swappedPriorName = makeEntry(action, inverse, {
            type: 'renameGrooveTemplate',
            payload: { ...redo.payload, expectedName: 'New Name' },
        });
        const wrongInverseType: RestoreNameAction = {
            type: 'restoreGrooveTemplateName',
            payload: { ...inverse.payload, name: 'Tampered' },
        };
        const entries = [
            crossTemplateInverse,
            crossTemplateRedo,
            swappedExpectedName,
            swappedPriorName,
            makeEntry(action, wrongInverseType, redo),
            makeEntry(action, inverse),
            makeEntry(action, null, redo),
        ];
        expect(entries.map(validateRename)).toEqual([false, false, false, false, false, false, false]);
    });
});
