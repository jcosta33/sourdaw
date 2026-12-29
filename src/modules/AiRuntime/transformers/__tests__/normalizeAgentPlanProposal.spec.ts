import { describe, expect, it } from 'vitest';

import { type AgentPlanProposal } from '../../models/AgentRun';
import { normalizeAgentPlanProposal } from '../normalizeAgentPlanProposal';

function createProposal(scope: AgentPlanProposal['scope']): AgentPlanProposal {
    return {
        semantic: { classification: 'simple', uncertainty: [] },
        objective: 'Copy a bounded articulation gesture.',
        constraints: ['Stay within the proposed command scope.'],
        scope,
        capabilityIds: ['copyMidiArticulations'],
        assetIds: [],
        alternatives: [],
        validationStrategy: ['Validate through the command authority parser.'],
        stoppingConditions: ['Stop before mutation if the scope is invalid.'],
    };
}

describe('normalizeAgentPlanProposal', () => {
    it('accepts point target ranges', () => {
        const proposal = createProposal({
            targetIds: ['clip-chorus-two'],
            targetRanges: [{ startBeat: 4, endBeat: 4 }],
            protectedTargetIds: [],
            protectedRanges: [],
        });

        expect(normalizeAgentPlanProposal(proposal)?.scope.targetRanges).toEqual([{ startBeat: 4, endBeat: 4 }]);
    });

    it('rejects point protected ranges', () => {
        const proposal = createProposal({
            targetIds: ['clip-chorus-two'],
            targetRanges: [],
            protectedTargetIds: ['clip-chorus-one'],
            protectedRanges: [{ startBeat: 4, endBeat: 4 }],
        });

        expect(normalizeAgentPlanProposal(proposal)).toBeNull();
    });

    it('rejects inverted target ranges', () => {
        const proposal = createProposal({
            targetIds: ['clip-chorus-two'],
            targetRanges: [{ startBeat: 5, endBeat: 4 }],
            protectedTargetIds: [],
            protectedRanges: [],
        });

        expect(normalizeAgentPlanProposal(proposal)).toBeNull();
    });

    const emptyScope = { targetIds: [], targetRanges: [], protectedTargetIds: [], protectedRanges: [] };

    function withTargetRanges(targetRanges: unknown) {
        return { ...createProposal(emptyScope), scope: { ...emptyScope, targetRanges } };
    }

    function withUncertainty(uncertainty: unknown) {
        return { ...createProposal(emptyScope), semantic: { classification: 'simple', uncertainty } };
    }

    it.each([
        { form: 'missing', targetRanges: undefined },
        { form: 'null', targetRanges: null },
    ])('reads $form target ranges as none', ({ targetRanges }) => {
        expect(normalizeAgentPlanProposal(withTargetRanges(targetRanges))?.scope.targetRanges).toEqual([]);
    });

    it.each([
        { form: 'a negative beat', targetRanges: [{ startBeat: -1, endBeat: 4 }] },
        { form: 'a non-finite beat', targetRanges: [{ startBeat: 0, endBeat: Number.POSITIVE_INFINITY }] },
        { form: 'an item with no beats', targetRanges: [{}] },
        { form: 'an object instead of a list', targetRanges: {} },
        { form: 'text instead of a list', targetRanges: 'bars 1 to 2' },
    ])('refuses target ranges holding $form', ({ targetRanges }) => {
        expect(normalizeAgentPlanProposal(withTargetRanges(targetRanges))).toBeNull();
    });

    it('requires the protected ranges', () => {
        const proposal = createProposal(emptyScope);
        const scope = { targetIds: [], targetRanges: [], protectedTargetIds: [] };

        expect(normalizeAgentPlanProposal({ ...proposal, scope })).toBeNull();
    });

    it('keeps unadvertised uncertainty wording as one unspecified entry, and reads its own output the same', () => {
        const normalized = normalizeAgentPlanProposal(
            withUncertainty(['ambiguous-target', 'not sure', '', 'x'.repeat(513)])
        );

        expect(normalized?.semantic.uncertainty).toEqual(['ambiguous-target', 'unspecified']);
        expect(normalizeAgentPlanProposal(normalized)).toEqual(normalized);
    });

    it.each([
        { form: 'a number', uncertainty: [1] },
        { form: 'text instead of a list', uncertainty: 'not sure' },
        { form: 'more entries than the limit', uncertainty: Array.from({ length: 33 }, () => 'not sure') },
    ])('refuses uncertainty holding $form', ({ uncertainty }) => {
        expect(normalizeAgentPlanProposal(withUncertainty(uncertainty))).toBeNull();
    });
});
