import { AGENT_CONTEXT_RECEIPT_EVIDENCE_MAX_CHARACTERS } from '../../models/AgentContext';
import { REMOTE_EVIDENCE_AGENT_DATA_CATEGORIES } from '../../models/AgentDataPolicy';
import { createAnswerInterpretationToolSchema } from '../../models/AnswerInterpretation';
import { CREATIVE_INTERPRETATION_TOOL_NAME, isPublicCreativeInterpretation } from '../../models/CreativeInterpretation';
import { MAX_LLM_ACTIONS_PER_BATCH } from '../../models/LlmActionLimits';
import { READONLY_ANSWER_MAX_OUTPUT_TOKENS } from '../../models/PlanningProfile';
import { type ToolSchema } from '../../models/ToolDefinitions';
import { type LocalWorkflowGrounding, WORKFLOW_CAPABILITY_TOOL_NAME } from '../../models/WorkflowCapability';
import { type ToolCallResult } from '../../transformers/toolCallParser';
import { matchesJsonSchema } from '../../validators/matchesJsonSchema';
import { admitAnswerInterpretation } from '../admitAnswerInterpretation';
import { admitPerceptualGoalDecline } from '../admitPerceptualGoalDecline';
import { admitPlanningInterpretation } from '../admitPlanningInterpretation';
import { admitWorkflowMetricIntake } from '../admitWorkflowMetricIntake';
import { BRIEF_COMPILE_TOOL_NAME, RECIPE_EXPANSION_TOOL_NAME, TRANSFORM_COMPILE_TOOL_NAME } from '../agentToolCatalog';
import { type ApplicationOwnedToolLoopOutcome, runApplicationOwnedToolLoop } from '../applicationOwnedToolLoop';
import { createPlanningInterpretationToolSchema } from '../createPlanningInterpretationToolSchema';
import { executeBriefCompile } from '../executeBriefCompile';
import { executeRecipeExpansion } from '../executeRecipeExpansion';
import { executeTransformCompile } from '../executeTransformCompile';
import { generateToolPlanningOutcome } from '../llmOrchestration/inference';
import { projectPlanningProviderToolSchemas, type PlanningAnswerPhase } from '../projectPlanningProviderToolSchemas';
import { projectWorkflowMetricToolSchemas } from '../projectWorkflowMetricToolSchemas';
import { settledProjectContentMatches } from '../settledProjectContentMatches';

import { type PromptPlanningRun } from './promptPlanningTypes';

import type { HostedTurnRequest } from '../llmOrchestration/planning/toolPlanningTypes';

type ToolLoopInput = Parameters<typeof runApplicationOwnedToolLoop>[0];
type InterpretationAdmission = ReturnType<NonNullable<ToolLoopInput['interpretation']>['admit']>;
type AnswerInterpretationAdmission = ReturnType<NonNullable<ToolLoopInput['answerInterpretation']>['admit']>;

function admitWorkflowMetricChoice(
    run: PromptPlanningRun,
    call: ToolCallResult,
    turn: number
): InterpretationAdmission {
    const { metricCatalog, workflowMetricScopes } = run.prepared;
    const authorityState = run.prepared.authorities;
    const admission = admitWorkflowMetricIntake({
        call,
        turn,
        catalog: metricCatalog,
        scopes: workflowMetricScopes,
    });
    if (admission.status !== 'admitted') {
        return admission;
    }
    authorityState.metricAuthority = admission.authority;
    authorityState.admittedWorkflow = admission.scope;
    return {
        status: 'admitted',
        providerProjection: { kind: 'metric-intent', catalogId: metricCatalog.catalogId },
        receipt: {
            data: {
                kind: 'metric-intent',
                origin: 'admitted-workflow',
                capabilityId: admission.scope.capabilityId,
                catalogId: metricCatalog.catalogId,
                intentKind: admission.authority.kind,
                goals: admission.authority.goals,
            },
            summary: 'Finite workflow intent admitted; acoustic approval requires actual compatible proof.',
        },
    };
}

function readMetricProviderProjection(
    metricAuthority: PromptPlanningRun['prepared']['authorities']['metricAuthority'],
    catalogId: string
) {
    if (metricAuthority === undefined) {
        return undefined;
    }
    return { kind: 'metric-intent' as const, catalogId };
}

function admitCreativeInterpretationChoice(
    run: PromptPlanningRun,
    creativeCatalog: NonNullable<PromptPlanningRun['prepared']['creativeCatalog']>,
    call: ToolCallResult,
    turn: number
): InterpretationAdmission {
    const { answerCatalog, metricCatalog } = run.prepared;
    const authorityState = run.prepared.authorities;
    const admission = admitPlanningInterpretation({
        creative: creativeCatalog,
        answer: answerCatalog,
        metric: metricCatalog,
        turn,
        call,
        projectRevision: run.input.projectRevision ?? '',
    });
    if (admission.status !== 'admitted') {
        return admission;
    }
    if ('metricAuthority' in admission) {
        authorityState.metricAuthority = admission.metricAuthority;
    }
    if (admission.kind === 'literal') {
        return {
            status: 'admitted',
            providerProjection: { kind: 'metric-intent', catalogId: metricCatalog.catalogId },
            receipt: {
                data: {
                    kind: 'metric-intent',
                    catalogId: metricCatalog.catalogId,
                    intentKind: 'literal',
                    goals: [],
                },
                summary: 'Whole-request literal intent admitted without creative mutation authority.',
            },
        };
    }
    if (admission.kind !== 'creative') {
        return { status: 'rejected', reason: 'Answer authority cannot become creative authority.' };
    }
    authorityState.creativeAuthority = admission.authority;
    const publicReadingReceipt: { creativeInterpretation?: string } = {};
    if ('creativeInterpretation' in admission && isPublicCreativeInterpretation(admission.creativeInterpretation)) {
        publicReadingReceipt.creativeInterpretation = admission.creativeInterpretation;
    }
    return {
        status: 'admitted',
        providerProjection: readMetricProviderProjection(authorityState.metricAuthority, metricCatalog.catalogId),
        receipt: {
            data: {
                kind: 'metric-intent',
                catalogId: metricCatalog.catalogId,
                intentKind: authorityState.metricAuthority?.kind ?? 'unverified',
                goals: authorityState.metricAuthority?.goals ?? [],
                authorityId: admission.authority.authorityId,
                mode: admission.authority.mode,
                targets: admission.authority.targets,
                editDimensions: admission.authority.editDimensions,
                prohibitions: admission.authority.prohibitions,
                creationSlots: admission.authority.creationSlots,
                ...publicReadingReceipt,
            },
            summary:
                'Creative interpretation admitted; acoustic goals require actual compatible preview proof before approval.',
        },
    };
}

function admitInterpretationCall(
    run: PromptPlanningRun,
    creativeCatalog: NonNullable<PromptPlanningRun['prepared']['creativeCatalog']>,
    call: ToolCallResult,
    turn: number
): InterpretationAdmission {
    if (call.name === WORKFLOW_CAPABILITY_TOOL_NAME) {
        return admitWorkflowMetricChoice(run, call, turn);
    }
    return admitCreativeInterpretationChoice(run, creativeCatalog, call, turn);
}

function createInterpretationOption(run: PromptPlanningRun): NonNullable<ToolLoopInput['interpretation']> | undefined {
    const { creativeCatalog } = run.prepared;
    if (creativeCatalog === undefined) {
        return undefined;
    }
    return {
        toolName: CREATIVE_INTERPRETATION_TOOL_NAME,
        workflowToolName: WORKFLOW_CAPABILITY_TOOL_NAME,
        admit: (call, identity) => admitInterpretationCall(run, creativeCatalog, call, identity.turn),
    };
}

function admitAnswerInterpretationCall(run: PromptPlanningRun, call: ToolCallResult): AnswerInterpretationAdmission {
    const { answerCatalog, creativeCatalog, metricCatalog } = run.prepared;
    const projectRevision = run.input.projectRevision ?? '';
    if (call.name === CREATIVE_INTERPRETATION_TOOL_NAME && creativeCatalog !== undefined) {
        const admission = admitPlanningInterpretation({
            creative: creativeCatalog,
            answer: answerCatalog,
            metric: metricCatalog,
            call,
            projectRevision,
        });
        if (admission.status !== 'admitted' || admission.kind === 'answer') {
            return admission;
        }
        return { status: 'rejected', reason: 'Creative authority cannot become answer authority.' };
    }
    return admitAnswerInterpretation({ catalog: answerCatalog, call, projectRevision });
}

function createAnswerInterpretationOption(run: PromptPlanningRun): NonNullable<ToolLoopInput['answerInterpretation']> {
    return {
        jointToolName: run.prepared.readonly ? undefined : CREATIVE_INTERPRETATION_TOOL_NAME,
        admit: (call) => admitAnswerInterpretationCall(run, call),
    };
}

type RequestTurnInput = Parameters<ToolLoopInput['requestTurn']>[0];
type PlanningTurnOutcome = Awaited<ReturnType<typeof generateToolPlanningOutcome>>;

function readTurnPhase(request: RequestTurnInput): PlanningAnswerPhase {
    if (request.answerOnly) {
        return 'answer';
    }
    if (request.answerIntakeOnly) {
        return 'intake';
    }
    return 'planning';
}

function createPhaseToolSchemas(
    run: PromptPlanningRun,
    phase: PlanningAnswerPhase,
    planningContext: ReturnType<PromptPlanningRun['prepared']['buildPlanningContext']>,
    wholeRequestIntake: RequestTurnInput['wholeRequestIntake']
): ToolSchema[] {
    const {
        answerCatalog,
        creativeCatalog,
        metricCatalog,
        providerToolSchemas,
        recipeObjectiveDetail,
        workflowMetricScopes,
    } = run.prepared;
    const turnSchemas = projectWorkflowMetricToolSchemas({
        schemas: providerToolSchemas,
        phase: wholeRequestIntake,
        catalog: metricCatalog,
        scopes: workflowMetricScopes,
    });
    const schemas = turnSchemas.filter((schema) => schema.function.name !== CREATIVE_INTERPRETATION_TOOL_NAME);
    if (phase === 'intake' && !run.prepared.readonly) {
        schemas.push(createAnswerInterpretationToolSchema(answerCatalog));
    }
    if (creativeCatalog !== undefined) {
        schemas.push(
            createPlanningInterpretationToolSchema({
                creative: creativeCatalog,
                answer: answerCatalog,
                binding: planningContext.planningBinding,
                metric: metricCatalog,
                recipeObjectiveDetail,
            })
        );
    }
    return projectPlanningProviderToolSchemas(schemas, phase, run.input.profile, wholeRequestIntake);
}

function createHostedTurn(
    run: PromptPlanningRun,
    request: RequestTurnInput,
    phase: PlanningAnswerPhase
): HostedTurnRequest {
    const { readonly, initialPlanningContext } = run.prepared;
    const hostedTurn: HostedTurnRequest = {
        firstUserMessage: initialPlanningContext.message,
        history: request.history,
        budgetNote: request.budgetNote,
        transientOnsetsDiscovered: request.transientOnsetsDiscovered,
        localReceiptContextComplete:
            request.receiptContext === null ||
            request.receiptContext.length <= AGENT_CONTEXT_RECEIPT_EVIDENCE_MAX_CHARACTERS,
    };
    if (readonly) {
        hostedTurn.maxOutputTokens = READONLY_ANSWER_MAX_OUTPUT_TOKENS;
    }
    if (!readonly && phase === 'planning') {
        hostedTurn.answersSchemaInvalidCalls = true;
    }
    if (initialPlanningContext.hostedThreadCarriesMeasurement) {
        hostedTurn.messageDataCategories = REMOTE_EVIDENCE_AGENT_DATA_CATEGORIES;
    }
    return hostedTurn;
}

function createLocalWorkflowGrounding(
    run: PromptPlanningRun,
    planningContext: ReturnType<PromptPlanningRun['prepared']['buildPlanningContext']>
): LocalWorkflowGrounding {
    const localWorkflowGrounding: LocalWorkflowGrounding = {
        keptCapabilityIds: planningContext.localWorkflowCapabilityIds,
    };
    const admittedWorkflow = run.prepared.authorities.admittedWorkflow;
    if (admittedWorkflow !== undefined) {
        localWorkflowGrounding.admittedCapabilityId = admittedWorkflow.capabilityId;
    }
    return localWorkflowGrounding;
}

function readTurnRejection(input: {
    run: PromptPlanningRun;
    turn: PlanningTurnOutcome;
    phase: PlanningAnswerPhase;
    phaseSchemas: readonly ToolSchema[];
}): Extract<PlanningTurnOutcome, { status: 'rejected' }> | null {
    const { run, turn, phase, phaseSchemas } = input;
    if (turn.status !== 'complete' || (!run.prepared.readonly && phase === 'planning')) {
        return null;
    }
    if (
        turn.toolCalls.length === 0 ||
        turn.proposal !== null ||
        turn.toolCalls.some((call) => {
            const schema = phaseSchemas.find((tool) => tool.function.name === call.name);
            return schema === undefined || !matchesJsonSchema(call.arguments, schema.function.parameters);
        })
    ) {
        return {
            status: 'rejected',
            reason: run.prepared.readonly
                ? 'Explain refused a tool turn outside its read-only profile.'
                : 'Planning refused a tool turn outside its active phase.',
        };
    }
    return null;
}

function readRequestPlanningContext(
    run: PromptPlanningRun,
    request: RequestTurnInput,
    phase: PlanningAnswerPhase
): ReturnType<PromptPlanningRun['prepared']['buildPlanningContext']> {
    if (request.receiptContext === null) {
        return run.prepared.initialPlanningContext;
    }
    return run.prepared.buildPlanningContext(request.receiptContext, phase);
}

function createRequestTurn(run: PromptPlanningRun): ToolLoopInput['requestTurn'] {
    return async (request) => {
        const phase = readTurnPhase(request);
        const planningContext = readRequestPlanningContext(run, request, phase);
        const phaseSchemas = createPhaseToolSchemas(run, phase, planningContext, request.wholeRequestIntake);
        if (!planningContext.authorityComplete) {
            throw new Error('Provider planning cannot continue with incomplete relevant authority.');
        }
        const systemPrompt = run.prepared.getPlanningSystemPrompt(phase);
        const hostedTurn = createHostedTurn(run, request, phase);
        const localWorkflowGrounding = createLocalWorkflowGrounding(run, planningContext);
        const { signal, prompt, onProviderResult, streamIdentity, onProviderAttempt } = run.input;
        const turn = await generateToolPlanningOutcome(
            systemPrompt,
            planningContext.message,
            phaseSchemas,
            signal,
            prompt,
            onProviderResult,
            streamIdentity,
            onProviderAttempt,
            request.directive,
            hostedTurn,
            planningContext.localMessage,
            localWorkflowGrounding
        );
        return readTurnRejection({ run, turn, phase, phaseSchemas }) ?? turn;
    };
}

function createMeasurementOpportunityReader(
    run: PromptPlanningRun
): NonNullable<ToolLoopInput['readMeasurementOpportunity']> {
    const readonly = run.prepared.readonly;
    const authorityState = run.prepared.authorities;
    return () => {
        if (
            readonly ||
            authorityState.metricAuthority === undefined ||
            authorityState.metricAuthority.callId === null ||
            authorityState.metricAuthority.turn === null
        ) {
            return null;
        }
        return {
            authorityId: authorityState.metricAuthority.authorityId,
            callId: authorityState.metricAuthority.callId,
            turn: authorityState.metricAuthority.turn,
            revision: authorityState.metricAuthority.revision,
            required:
                authorityState.metricAuthority.kind === 'perceptual' ||
                authorityState.metricAuthority.kind === 'comparative',
            available: settledProjectContentMatches(authorityState.metricAuthority.revision),
        };
    };
}

function createRequiredIntakeOption(run: PromptPlanningRun): Partial<Pick<ToolLoopInput, 'requireWholeRequestIntake'>> {
    if (run.prepared.readonly) {
        return {};
    }
    return { requireWholeRequestIntake: true };
}

function createDeclineLoopOption(run: PromptPlanningRun): Partial<Pick<ToolLoopInput, 'declineAdmission'>> {
    const { creativeCatalog } = run.prepared;
    if (creativeCatalog === undefined) {
        return {};
    }
    const { prompt, context } = run.input;
    return {
        declineAdmission: (decline) =>
            admitPerceptualGoalDecline({
                decline,
                prompt,
                context,
                unresolvedExplicitReferences: creativeCatalog.unresolvedExplicitReferences,
            }),
    };
}

function createTransformLoopOptions(
    run: PromptPlanningRun
): Partial<Pick<ToolLoopInput, 'transform' | 'recipe' | 'brief'>> {
    const { transformSnapshot, offersBrief } = run.prepared;
    if (transformSnapshot === null) {
        return {};
    }
    const { prompt, context, streamIdentity } = run.input;
    return {
        transform: {
            toolName: TRANSFORM_COMPILE_TOOL_NAME,
            revision: transformSnapshot.revision,
            execute: (call, { callId, turn }) =>
                executeTransformCompile({ call, callId, turn, snapshot: transformSnapshot }),
        },
        recipe: {
            toolName: RECIPE_EXPANSION_TOOL_NAME,
            revision: transformSnapshot.revision,
            execute: (call, { callId, turn, ordinal }) =>
                executeRecipeExpansion({
                    call,
                    callId,
                    turn,
                    ordinal,
                    context,
                    revision: transformSnapshot.revision,
                }),
        },
        brief: {
            toolName: BRIEF_COMPILE_TOOL_NAME,
            revision: transformSnapshot.revision,
            execute: (call, { callId, turn }) =>
                executeBriefCompile({
                    call,
                    callId,
                    turn,
                    revision: transformSnapshot.revision,
                    prompt,
                    context,
                    sourceRunId: streamIdentity?.runId ?? null,
                    isBriefOffered: offersBrief,
                    isBriefRequested: () => run.prepared.authorities.creativeAuthority?.mode === 'brief',
                }),
        },
    };
}

function createToolLoopOptions(run: PromptPlanningRun): ToolLoopInput {
    const { input, prepared } = run;
    return {
        musicalContentBinding: input.musicalContentBinding,
        offeredMusicalWorkflows: prepared.offeredMusicalWorkflows,
        readCreativeAuthority: () => prepared.authorities.creativeAuthority,
        readMeasurementOpportunity: createMeasurementOpportunityReader(run),
        transientOnsetRead: prepared.transientRead,
        textReceiptCharacterBudget: AGENT_CONTEXT_RECEIPT_EVIDENCE_MAX_CHARACTERS,
        loopId: `planning-${crypto.randomUUID()}`,
        limits: {
            maxCallsPerTurn: MAX_LLM_ACTIONS_PER_BATCH + 2,
            maxTotalCalls: MAX_LLM_ACTIONS_PER_BATCH + 16,
        },
        terminalToolNames: prepared.terminalToolNames,
        signal: input.signal,
        interpretation: createInterpretationOption(run),
        answerInterpretation: createAnswerInterpretationOption(run),
        measurement: prepared.createMeasurement(),
        requestTurn: createRequestTurn(run),
        ...createRequiredIntakeOption(run),
        ...createDeclineLoopOption(run),
        ...createTransformLoopOptions(run),
    };
}

export async function runProviderPlanning(run: PromptPlanningRun): Promise<ApplicationOwnedToolLoopOutcome> {
    return runApplicationOwnedToolLoop(createToolLoopOptions(run)).finally(() => run.prepared.transientRead?.dispose());
}
