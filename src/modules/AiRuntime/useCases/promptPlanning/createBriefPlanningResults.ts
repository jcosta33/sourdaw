import { type BriefReadingOffer } from '../../models/BriefReading';
import { type IntentResult } from '../../models/IntentResult';
import { type ProjectContext } from '../../models/ProjectContext';
import { type RetainedCompilation } from '../../models/RetainedCompilation';
import { type admitBriefProposal } from '../admitBriefProposal';
import { type readBriefMixIntent } from '../readBriefMixIntent';
import { type buildBriefReadings } from '../vibeRun/buildBriefReadings';
import { describeBriefReadings } from '../vibeRun/describeBriefReadings';
import { planBriefVibeRun } from '../vibeRun/planBriefVibeRun';
import { readUnmatchedMixQualities } from '../vibeRun/readUnmatchedMixQualities';

import type { ApplicationOwnedToolLoopOutcome } from '../applicationOwnedToolLoop';
import type { PromptPlanningProposal, PromptPlanningRun } from './promptPlanningTypes';

export type BriefPlan = {
    brief: Extract<RetainedCompilation, { kind: 'brief' }>;
    action: Extract<ReturnType<typeof admitBriefProposal>, { status: 'admitted' }>['action'];
    mixIntent: NonNullable<ReturnType<typeof readBriefMixIntent>>;
    metricGoalState: string;
    readings: ReturnType<typeof buildBriefReadings>;
    /** The provider's proposal, declaring the protection the card shows for this brief. */
    providerProposal: PromptPlanningProposal['providerProposal'];
};

type BriefResultInput = {
    run: PromptPlanningRun;
    outcome: Extract<ApplicationOwnedToolLoopOutcome, { status: 'complete' }>;
    creativeAuthorityFields: Pick<IntentResult, 'creativeAuthority'>;
    plan: BriefPlan;
};

function resolveProtectedTrackObjects(
    ids: readonly string[],
    context: ProjectContext
): Array<{ id: string; name: string }> {
    const names = new Map<string, string>();
    for (const track of context.tracks) {
        names.set(track.id, track.name);
        for (const clip of track.clips) {
            names.set(clip.id, clip.name);
        }
    }
    return ids.map((id) => ({ id, name: names.get(id) ?? id }));
}

function attachBriefPerceptualConstraints(result: IntentResult, plan: BriefPlan, context: ProjectContext): void {
    const reading = plan.brief.constraintReading;
    const hasReading = reading !== undefined && (reading.constraints.length > 0 || reading.unsupported.length > 0);
    const protectedUnchanged = resolveProtectedTrackObjects(
        plan.providerProposal?.scope.protectedTargetIds ?? [],
        context
    );
    if (hasReading || protectedUnchanged.length > 0) {
        const facts: NonNullable<IntentResult['protectionFacts']> = {
            protectedUnchanged,
            protectedControls: [],
        };
        if (hasReading) {
            facts.perceptualConstraints = reading;
        }
        result.protectionFacts = facts;
    }
}

function createBriefReadingsResult(input: BriefResultInput): IntentResult {
    const { run, plan, creativeAuthorityFields } = input;
    const { prompt, context } = run.input;
    const { providerProposal } = plan;
    const unmatchedQualities = readUnmatchedMixQualities({
        prompt,
        context,
        brief: plan.brief.brief,
        perceptualConstraints: plan.brief.constraintReading,
    });
    const briefReadings: BriefReadingOffer = {
        catalogId: plan.mixIntent.catalogId,
        metricGoalState: plan.metricGoalState,
        readings: plan.readings,
        brief: plan.brief.brief,
    };
    if (unmatchedQualities.length > 0) {
        briefReadings.unmatchedQualities = unmatchedQualities;
    }
    if (providerProposal !== null) {
        briefReadings.providerProposal = providerProposal;
    }
    if (run.applicationToolReceiptFields.terminalMeasurementSettlement !== undefined) {
        briefReadings.terminalMeasurementSettlement = run.applicationToolReceiptFields.terminalMeasurementSettlement;
    }
    const result: IntentResult = {
        metricGoalState: plan.metricGoalState,
        actions: [plan.action],
        rawText: prompt,
        requiresConfirmation: true,
        providerKnownTargetIds: [],
        ...run.applicationToolReceiptFields,
        ...creativeAuthorityFields,
    };
    if (providerProposal !== null) {
        result.providerProposal = providerProposal;
    }
    attachBriefPerceptualConstraints(result, plan, context);
    result.plannedRunLines = describeBriefReadings(plan.readings, unmatchedQualities);
    result.briefReadings = briefReadings;
    return result;
}

async function createBriefVibeResult(input: BriefResultInput): Promise<IntentResult> {
    const { run, plan, creativeAuthorityFields } = input;
    const { prompt, context, projectRevision, streamIdentity, signal, onMeasurementAttempt, onVibeRunProgress } =
        run.input;
    const vibeRun = await planBriefVibeRun({
        prompt,
        context,
        brief: plan.brief.brief,
        mixIntent: plan.mixIntent,
        protectedTrackIds: plan.providerProposal?.scope.protectedTargetIds,
        runId: streamIdentity?.runId,
        sourceRevision: projectRevision,
        signal,
        admit: onMeasurementAttempt,
        priorReceipts: input.outcome.receipts,
        reading: plan.brief.constraintReading,
        onProgress: onVibeRunProgress,
    });
    const result: IntentResult = {
        metricGoalState: plan.metricGoalState,
        actions: [plan.action],
        rawText: prompt,
        requiresConfirmation: true,
        providerKnownTargetIds: [],
        ...run.applicationToolReceiptFields,
        ...creativeAuthorityFields,
    };
    if (plan.providerProposal !== null) {
        result.providerProposal = plan.providerProposal;
    }
    attachBriefPerceptualConstraints(result, plan, context);
    return { ...result, ...vibeRun };
}

export const briefPlanningResults = { createBriefReadingsResult, createBriefVibeResult };
