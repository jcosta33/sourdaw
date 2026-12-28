import { describe, expect, it } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';

import { type MetricGoalEvaluation } from '../../models/MetricGoalAdmission';
import { describeMetricGoalFailure } from '../describeMetricGoalFailure';

registerDeviceEnginePorts();

type Criterion = MetricGoalEvaluation['criteria'][number];

const TARGET_NAMES: Readonly<Record<string, string>> = {
    vocal: '“Lead Vocal”',
    drums: '“Drums”',
    bass: '“Bass”',
    keys: '“Keys”',
    bus: '“Mix Bus”',
};

function nameOf(targetId: string): string {
    return TARGET_NAMES[targetId] ?? `“${targetId}”`;
}

function makeCriterion(overrides: Partial<Criterion>): Criterion {
    return {
        goalId: 'goal-1',
        stepId: 'step-1',
        source: {
            kind: 'recipe',
            recipeId: 'vocal-muddy',
            catalogVersion: 1,
            recipeDigest: 'digest',
            expectationIndex: 0,
        },
        metricId: 'frequencyBandEnergy',
        band: 'low-mid',
        relation: 'decrease',
        targetValue: null,
        tolerance: 0,
        targetIds: ['vocal'],
        referenceTargetIds: [],
        range: { sectionId: null, startBeat: 0, endBeat: 4 },
        baseline: [0.182],
        observed: [0.1866],
        reference: [],
        initial: [0.182],
        final: [0.1866],
        outcome: 'not-met',
        unmet: { scope: 'batch', from: 0.182, to: 0.1866 },
        unit: 'ratio',
        status: 'blocked',
        ...overrides,
    };
}

describe('describeMetricGoalFailure', () => {
    it('explains a single-metric removes recipe failure with the descriptor prefix and no duplicate target name', () => {
        const message = describeMetricGoalFailure(
            makeCriterion({}),
            { targetId: 'vocal', from: 0.182, to: 0.1866 },
            nameOf
        );

        expect(message).toBe(
            'This change cannot be applied because it did not make “Lead Vocal” less muddy: low-mid band energy rose from 0.182 to 0.187 instead of falling. Nothing in the project was changed. Ask for a stronger change or a different fix instead.'
        );
    });

    it('reports stayed at when a decrease metric is unchanged', () => {
        const message = describeMetricGoalFailure(
            makeCriterion({}),
            { targetId: 'vocal', from: 0.182, to: 0.182 },
            nameOf
        );

        expect(message).toBe(
            'This change cannot be applied because it did not make “Lead Vocal” less muddy: low-mid band energy stayed at 0.182 instead of falling. Nothing in the project was changed. Ask for a stronger change or a different fix instead.'
        );
    });

    it('prints enough decimals for tiny deltas so the verb matches the displayed figures', () => {
        const message = describeMetricGoalFailure(
            makeCriterion({}),
            { targetId: 'vocal', from: 0.18201, to: 0.18204 },
            nameOf
        );

        expect(message).toBe(
            'This change cannot be applied because it did not make “Lead Vocal” less muddy: low-mid band energy rose from 0.18201 to 0.18204 instead of falling. Nothing in the project was changed. Ask for a stronger change or a different fix instead.'
        );
    });

    it('formats hertz as Hz and omits the removes prefix for a single-metric produces recipe', () => {
        const criterion = makeCriterion({
            source: {
                kind: 'recipe',
                recipeId: 'bus-bright',
                catalogVersion: 1,
                recipeDigest: 'digest',
                expectationIndex: 0,
            },
            metricId: 'spectralCentroid',
            band: null,
            relation: 'increase',
            targetIds: ['bus'],
            unit: 'hertz',
        });

        const fell = describeMetricGoalFailure(criterion, { targetId: 'bus', from: 2000, to: 1850 }, nameOf);
        const flat = describeMetricGoalFailure(criterion, { targetId: 'bus', from: 2000, to: 2000 }, nameOf);

        expect(fell).toBe(
            'This change cannot be applied because spectral centroid on “Mix Bus” fell from 2000 Hz to 1850 Hz instead of rising. Nothing in the project was changed. Ask for a stronger change or a different fix instead.'
        );
        expect(flat).toBe(
            'This change cannot be applied because spectral centroid on “Mix Bus” stayed at 2000 Hz instead of rising. Nothing in the project was changed. Ask for a stronger change or a different fix instead.'
        );
    });

    it('omits the descriptor prefix for a multi-metric recipe and names the failing metric directly', () => {
        const criterion = makeCriterion({
            source: {
                kind: 'recipe',
                recipeId: 'bus-intimate',
                catalogVersion: 1,
                recipeDigest: 'digest',
                expectationIndex: 0,
            },
            metricId: 'rms',
            band: null,
            relation: 'increase',
            targetIds: ['bus'],
            unit: 'dBFS',
        });

        const message = describeMetricGoalFailure(criterion, { targetId: 'bus', from: -18, to: -19.5 }, nameOf);

        expect(message).toBe(
            'This change cannot be applied because RMS level on “Mix Bus” fell from -18 dBFS to -19.5 dBFS instead of rising. Nothing in the project was changed. Ask for a stronger change or a different fix instead.'
        );
    });

    it('uses LU for match-current tolerance and LUFS for integrated loudness figures', () => {
        const criterion = makeCriterion({
            source: { kind: 'policy', policyId: 'integrated-loudness-match-v1' },
            metricId: 'integratedLoudness',
            band: null,
            relation: 'match-current',
            tolerance: 0.1,
            targetIds: ['drums'],
            referenceTargetIds: ['bass'],
            reference: [-14.5],
            unit: 'LUFS',
        });

        const message = describeMetricGoalFailure(criterion, { targetId: 'drums', from: -15.2, to: -14.2 }, nameOf);

        expect(message).toBe(
            'This change cannot be applied because integrated loudness on “Drums” reached -14.2 LUFS, outside 0.1 LU of the reference (-14.5 LUFS on “Bass”). Nothing in the project was changed. Use Re-preview to measure again, or ask for a different adjustment or fix instead.'
        );
    });

    it('picks the first failing reference for multi-reference ordering comparisons', () => {
        const greaterCriterion = makeCriterion({
            source: { kind: 'policy', policyId: 'spectral-centroid-comparison-v1' },
            metricId: 'spectralCentroid',
            band: null,
            relation: 'greater-than-current',
            targetIds: ['vocal'],
            referenceTargetIds: ['bass', 'keys'],
            reference: [800, 2200],
            unit: 'hertz',
        });
        const lessCriterion = makeCriterion({
            source: { kind: 'policy', policyId: 'crest-factor-comparison-v1' },
            metricId: 'crestFactor',
            band: null,
            relation: 'less-than-current',
            targetIds: ['drums'],
            referenceTargetIds: ['bass', 'keys'],
            reference: [14, 9],
            unit: 'dB',
        });

        const greaterMessage = describeMetricGoalFailure(
            greaterCriterion,
            { targetId: 'vocal', from: 1500, to: 1900 },
            nameOf
        );
        const lessMessage = describeMetricGoalFailure(lessCriterion, { targetId: 'drums', from: 8, to: 10 }, nameOf);

        expect(greaterMessage).toBe(
            'This change cannot be applied because spectral centroid on “Lead Vocal” reached 1900 Hz, not above the reference (2200 Hz on “Keys”). Nothing in the project was changed. Use Re-preview to measure again, or ask for a different adjustment or fix instead.'
        );
        expect(lessMessage).toBe(
            'This change cannot be applied because crest factor on “Drums” reached 10 dB, not below the reference (9 dB on “Keys”). Nothing in the project was changed. Use Re-preview to measure again, or ask for a different adjustment or fix instead.'
        );
    });

    it('explains target relation with tolerance, without tolerance, and when targetValue is null', () => {
        const base = makeCriterion({
            source: { kind: 'request-number', candidateId: 'cand-1', token: '-14 LUFS' },
            metricId: 'integratedLoudness',
            band: null,
            relation: 'target',
            targetValue: -14,
            tolerance: 0.5,
            targetIds: ['drums'],
            unit: 'LUFS',
        });

        expect(describeMetricGoalFailure(base, { targetId: 'drums', from: -16, to: -12.5 }, nameOf)).toBe(
            'This change cannot be applied because integrated loudness on “Drums” reached -12.5 LUFS instead of the requested -14 LUFS (within 0.5 LU). Nothing in the project was changed. Ask for a different adjustment or value instead.'
        );
        expect(
            describeMetricGoalFailure({ ...base, tolerance: 0 }, { targetId: 'drums', from: -16, to: -12.5 }, nameOf)
        ).toBe(
            'This change cannot be applied because integrated loudness on “Drums” reached -12.5 LUFS instead of the requested -14 LUFS. Nothing in the project was changed. Ask for a different adjustment or value instead.'
        );
        expect(
            describeMetricGoalFailure(
                { ...base, targetValue: null },
                { targetId: 'drums', from: -16, to: -12.5 },
                nameOf
            )
        ).toBe(
            'This change cannot be applied because the preview did not achieve the requested goal. Nothing in the project was changed. Ask for a stronger change or a different fix instead.'
        );
    });

    it('expands decimals on near-boundary comparison and target misses so printed figures still contradict the goal', () => {
        const ordering = makeCriterion({
            source: { kind: 'policy', policyId: 'spectral-centroid-comparison-v1' },
            metricId: 'spectralCentroid',
            band: null,
            relation: 'greater-than-current',
            targetIds: ['drums'],
            referenceTargetIds: ['bass'],
            reference: [2000],
            unit: 'hertz',
        });
        const match = makeCriterion({
            source: { kind: 'policy', policyId: 'integrated-loudness-match-v1' },
            metricId: 'integratedLoudness',
            band: null,
            relation: 'match-current',
            tolerance: 0.1,
            targetIds: ['drums'],
            referenceTargetIds: ['bass'],
            reference: [-13.9499],
            unit: 'LUFS',
        });
        const target = makeCriterion({
            source: { kind: 'request-number', candidateId: 'cand-2', token: '-14 LUFS' },
            metricId: 'integratedLoudness',
            band: null,
            relation: 'target',
            targetValue: -14,
            tolerance: 0.1,
            targetIds: ['drums'],
            unit: 'LUFS',
        });

        expect(describeMetricGoalFailure(ordering, { targetId: 'drums', from: 1900, to: 1999.9999 }, nameOf)).toBe(
            'This change cannot be applied because spectral centroid on “Drums” reached 1999.9999 Hz, not above the reference (2000 Hz on “Bass”). Nothing in the project was changed. Use Re-preview to measure again, or ask for a different adjustment or fix instead.'
        );
        expect(describeMetricGoalFailure(match, { targetId: 'drums', from: -15, to: -14.05 }, nameOf)).toBe(
            'This change cannot be applied because integrated loudness on “Drums” reached -14.05 LUFS, outside 0.1 LU of the reference (-13.9499 LUFS on “Bass”). Nothing in the project was changed. Use Re-preview to measure again, or ask for a different adjustment or fix instead.'
        );
        expect(describeMetricGoalFailure(target, { targetId: 'drums', from: -15, to: -14.1001 }, nameOf)).toBe(
            'This change cannot be applied because integrated loudness on “Drums” reached -14.1001 LUFS instead of the requested -14 LUFS (within 0.1 LU). Nothing in the project was changed. Ask for a different adjustment or value instead.'
        );
    });

    it('explains non-recipe hold, no-increase, and no-decrease failures with change units for tolerances', () => {
        const base = makeCriterion({
            source: { kind: 'request-number', candidateId: 'cand-3', token: '0.5 dB' },
            metricId: 'rms',
            band: null,
            relation: 'hold',
            tolerance: 0.5,
            targetIds: ['drums'],
            unit: 'dBFS',
        });

        expect(describeMetricGoalFailure(base, { targetId: 'drums', from: -18, to: -17 }, nameOf)).toBe(
            'This change cannot be applied because RMS level on “Drums” moved from -18 dBFS to -17 dBFS, beyond the allowed 0.5 dB. Nothing in the project was changed. Ask for a gentler change or a different fix instead.'
        );
        expect(
            describeMetricGoalFailure(
                { ...base, relation: 'no-increase' },
                { targetId: 'drums', from: -18, to: -17 },
                nameOf
            )
        ).toBe(
            'This change cannot be applied because RMS level on “Drums” rose from -18 dBFS to -17 dBFS, beyond the allowed 0.5 dB. Nothing in the project was changed. Ask for a gentler change or a different fix instead.'
        );
        expect(
            describeMetricGoalFailure(
                { ...base, relation: 'no-decrease' },
                { targetId: 'drums', from: -18, to: -19 },
                nameOf
            )
        ).toBe(
            'This change cannot be applied because RMS level on “Drums” fell from -18 dBFS to -19 dBFS, beyond the allowed 0.5 dB. Nothing in the project was changed. Ask for a gentler change or a different fix instead.'
        );
    });

    it('omits the removes prefix when a removing recipe criterion does not match its direction, expectation index, or metric', () => {
        const nonDirection = describeMetricGoalFailure(
            makeCriterion({ relation: 'no-increase', tolerance: 0.01 }),
            { targetId: 'vocal', from: 0.182, to: 0.195 },
            nameOf
        );
        const wrongIndex = describeMetricGoalFailure(
            makeCriterion({
                source: {
                    kind: 'recipe',
                    recipeId: 'vocal-muddy',
                    catalogVersion: 1,
                    recipeDigest: 'digest',
                    expectationIndex: 1,
                },
            }),
            { targetId: 'vocal', from: 0.182, to: 0.187 },
            nameOf
        );
        const wrongMetric = describeMetricGoalFailure(
            makeCriterion({ metricId: 'rms', band: null, unit: 'dBFS' }),
            { targetId: 'vocal', from: -18, to: -17 },
            nameOf
        );
        const wrongBand = describeMetricGoalFailure(
            makeCriterion({ band: 'high-mid' }),
            { targetId: 'vocal', from: 0.182, to: 0.187 },
            nameOf
        );

        expect(nonDirection).toBe(
            'This change cannot be applied because low-mid band energy on “Lead Vocal” rose from 0.182 to 0.195, beyond the allowed 0.01. Nothing in the project was changed. Ask for a gentler change or a different fix instead.'
        );
        expect(wrongIndex).toBe(
            'This change cannot be applied because low-mid band energy on “Lead Vocal” rose from 0.182 to 0.187 instead of falling. Nothing in the project was changed. Ask for a stronger change or a different fix instead.'
        );
        expect(wrongMetric).toBe(
            'This change cannot be applied because RMS level on “Lead Vocal” rose from -18 dBFS to -17 dBFS instead of falling. Nothing in the project was changed. Ask for a stronger change or a different fix instead.'
        );
        expect(wrongBand).toBe(
            'This change cannot be applied because high-mid band energy on “Lead Vocal” rose from 0.182 to 0.187 instead of falling. Nothing in the project was changed. Ask for a stronger change or a different fix instead.'
        );
    });

    it('falls back cleanly when violation is null', () => {
        const message = describeMetricGoalFailure(makeCriterion({}), null, nameOf);

        expect(message).toBe(
            'This change cannot be applied because the preview did not achieve the requested goal. Nothing in the project was changed. Ask for a stronger change or a different fix instead.'
        );
    });
});
