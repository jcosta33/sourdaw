import { AGENT_CONTEXT_RECEIPT_EVIDENCE_MAX_CHARACTERS } from '../../models/AgentContext';
import { REMOTE_EVIDENCE_AGENT_DATA_CATEGORIES } from '../../models/AgentDataPolicy';
import { createAnswerInterpretationToolSchema } from '../../models/AnswerInterpretation';

import { CREATIVE_INTERPRETATION_TOOL_NAME, isPublicCreativeInterpretation } from '../../models/CreativeInterpretation';

import { MAX_LLM_ACTIONS_PER_BATCH } from '../../models/LlmActionLimits';

import { READONLY_ANSWER_MAX_OUTPUT_TOKENS } from '../../models/PlanningProfile';

import { type LocalWorkflowGrounding, WORKFLOW_CAPABILITY_TOOL_NAME } from '../../models/WorkflowCapability';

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

import { generateToolPlanningOutcome, type HostedTurnRequest } from '../llmOrchestration/inference';

import { projectPlanningProviderToolSchemas, type PlanningAnswerPhase } from '../projectPlanningProviderToolSchemas';
import { projectWorkflowMetricToolSchemas } from '../projectWorkflowMetricToolSchemas';

import { settledProjectContentMatches } from '../settledProjectContentMatches';

import { type PromptPlanningRun } from './promptPlanningTypes';

export async function runProviderPlanning(run: PromptPlanningRun): Promise<ApplicationOwnedToolLoopOutcome> {
    const { input, prepared } = run;
    const {
        prompt,
        context,
        signal,
        projectRevision,
        streamIdentity,
        musicalContentBinding,
        onProviderAttempt,
        onProviderResult,
        profile,
    } = input;
    const {
        readonly,
        getPlanningSystemPrompt,
        buildPlanningContext,
        initialPlanningContext,
        metricCatalog,
        recipeObjectiveDetail,
        workflowMetricScopes,
        offersBrief,
        creativeCatalog,
        answerCatalog,
        providerToolSchemas,
        terminalToolNames,
        transformSnapshot,
        transientRead,
        createMeasurement,
        offeredMusicalWorkflows,
    } = prepared;
    const authorityState = prepared.authorities;
    const planningOutcome = await runApplicationOwnedToolLoop({
        musicalContentBinding,
        offeredMusicalWorkflows,
        readCreativeAuthority: () => authorityState.creativeAuthority,
        ...(readonly ? {} : { requireWholeRequestIntake: true as const }),
        // The loop binds this authority to the actual admitted generic or workflow intake.
        readMeasurementOpportunity: () => {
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
        },
        transientOnsetRead: transientRead,
        textReceiptCharacterBudget: AGENT_CONTEXT_RECEIPT_EVIDENCE_MAX_CHARACTERS,
        loopId: `planning-${crypto.randomUUID()}`,
        limits: {
            maxCallsPerTurn: MAX_LLM_ACTIONS_PER_BATCH + 2,
            maxTotalCalls: MAX_LLM_ACTIONS_PER_BATCH + 16,
        },
        terminalToolNames,
        signal,
        declineAdmission:
            creativeCatalog === undefined
                ? undefined
                : (decline) =>
                      admitPerceptualGoalDecline({
                          decline,
                          prompt,
                          context,
                          unresolvedExplicitReferences: creativeCatalog.unresolvedExplicitReferences,
                      }),
        transform:
            transformSnapshot === null
                ? undefined
                : {
                      toolName: TRANSFORM_COMPILE_TOOL_NAME,
                      revision: transformSnapshot.revision,
                      execute: (call, { callId, turn }) =>
                          executeTransformCompile({
                              call,
                              callId,
                              turn,
                              snapshot: transformSnapshot,
                          }),
                  },
        // An expansion reads the same captured project and revision the transform
        // compiler does, so what it expands is what the proposal is grounded against.
        recipe:
            transformSnapshot === null
                ? undefined
                : {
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
        // Every writing request answers `brief.compile` with a typed receipt, so a provider
        // that names it where it was not offered (the Prompt Bar, WebLLM) is told why.
        brief:
            transformSnapshot === null
                ? undefined
                : {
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
                              isBriefRequested: () => authorityState.creativeAuthority?.mode === 'brief',
                          }),
                  },
        interpretation:
            creativeCatalog === undefined
                ? undefined
                : {
                      toolName: CREATIVE_INTERPRETATION_TOOL_NAME,
                      workflowToolName: WORKFLOW_CAPABILITY_TOOL_NAME,
                      admit: (call, identity) => {
                          if (call.name === WORKFLOW_CAPABILITY_TOOL_NAME) {
                              const admission = admitWorkflowMetricIntake({
                                  call,
                                  turn: identity.turn,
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
                                  providerProjection: {
                                      kind: 'metric-intent',
                                      catalogId: metricCatalog.catalogId,
                                  },
                                  receipt: {
                                      data: {
                                          kind: 'metric-intent',
                                          origin: 'admitted-workflow',
                                          capabilityId: admission.scope.capabilityId,
                                          catalogId: metricCatalog.catalogId,
                                          intentKind: admission.authority.kind,
                                          goals: admission.authority.goals,
                                      },
                                      summary:
                                          'Finite workflow intent admitted; acoustic approval requires actual compatible proof.',
                                  },
                              };
                          }
                          const admission = admitPlanningInterpretation({
                              creative: creativeCatalog,
                              answer: answerCatalog,
                              metric: metricCatalog,
                              turn: identity.turn,
                              call,
                              projectRevision: projectRevision ?? '',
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
                                  providerProjection: {
                                      kind: 'metric-intent',
                                      catalogId: metricCatalog.catalogId,
                                  },
                                  receipt: {
                                      data: {
                                          kind: 'metric-intent',
                                          catalogId: metricCatalog.catalogId,
                                          intentKind: 'literal',
                                          goals: [],
                                      },
                                      summary:
                                          'Whole-request literal intent admitted without creative mutation authority.',
                                  },
                              };
                          }
                          if (admission.kind !== 'creative') {
                              return {
                                  status: 'rejected',
                                  reason: 'Answer authority cannot become creative authority.',
                              };
                          }
                          authorityState.creativeAuthority = admission.authority;
                          const publicReadingReceipt: { creativeInterpretation?: string } = {};
                          if (
                              'creativeInterpretation' in admission &&
                              isPublicCreativeInterpretation(admission.creativeInterpretation)
                          ) {
                              publicReadingReceipt.creativeInterpretation = admission.creativeInterpretation;
                          }
                          return {
                              status: 'admitted',
                              providerProjection:
                                  authorityState.metricAuthority === undefined
                                      ? undefined
                                      : { kind: 'metric-intent', catalogId: metricCatalog.catalogId },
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
                      },
                  },
        answerInterpretation: {
            jointToolName: readonly ? undefined : CREATIVE_INTERPRETATION_TOOL_NAME,
            admit: (call) => {
                if (call.name === CREATIVE_INTERPRETATION_TOOL_NAME && creativeCatalog !== undefined) {
                    const admission = admitPlanningInterpretation({
                        creative: creativeCatalog,
                        answer: answerCatalog,
                        metric: metricCatalog,
                        call,
                        projectRevision: projectRevision ?? '',
                    });
                    return admission.status !== 'admitted' || admission.kind === 'answer'
                        ? admission
                        : {
                              status: 'rejected',
                              reason: 'Creative authority cannot become answer authority.',
                          };
                }
                return admitAnswerInterpretation({
                    catalog: answerCatalog,
                    call,
                    projectRevision: projectRevision ?? '',
                });
            },
        },
        measurement: createMeasurement(),
        requestTurn: async ({
            receiptContext,
            directive,
            history,
            budgetNote,
            transientOnsetsDiscovered,
            answerOnly,
            answerIntakeOnly,
            wholeRequestIntake,
        }) => {
            let phase: PlanningAnswerPhase = 'planning';
            if (answerOnly) {
                phase = 'answer';
            } else if (answerIntakeOnly) {
                phase = 'intake';
            }
            const planningContext =
                receiptContext === null ? initialPlanningContext : buildPlanningContext(receiptContext, phase);
            const turnSchemas = projectWorkflowMetricToolSchemas({
                schemas: providerToolSchemas,
                phase: wholeRequestIntake,
                catalog: metricCatalog,
                scopes: workflowMetricScopes,
            });
            const phaseSchemas = projectPlanningProviderToolSchemas(
                [
                    ...turnSchemas.filter((schema) => schema.function.name !== CREATIVE_INTERPRETATION_TOOL_NAME),
                    ...(phase === 'intake' && !readonly ? [createAnswerInterpretationToolSchema(answerCatalog)] : []),
                    ...(creativeCatalog === undefined
                        ? []
                        : [
                              createPlanningInterpretationToolSchema({
                                  creative: creativeCatalog,
                                  answer: answerCatalog,
                                  binding: planningContext.planningBinding,
                                  metric: metricCatalog,
                                  recipeObjectiveDetail,
                              }),
                          ]),
                ],
                phase,
                profile,
                wholeRequestIntake
            );
            if (!planningContext.authorityComplete) {
                throw new Error('Provider planning cannot continue with incomplete relevant authority.');
            }
            const systemPrompt = getPlanningSystemPrompt(phase);
            // A hosted turn repeats the run's first message, with receipts as earlier turns.
            // The local backend instead reads the receipts restated in its prompt.
            const hostedTurn: HostedTurnRequest = {
                firstUserMessage: initialPlanningContext.message,
                history,
                budgetNote,
                transientOnsetsDiscovered,
                localReceiptContextComplete:
                    receiptContext === null || receiptContext.length <= AGENT_CONTEXT_RECEIPT_EVIDENCE_MAX_CHARACTERS,
            };
            if (readonly) {
                hostedTurn.maxOutputTokens = READONLY_ANSWER_MAX_OUTPUT_TOKENS;
            }
            if (!readonly && phase === 'planning') {
                // General planning can return a correctable receipt for a schema-invalid call.
                hostedTurn.answersSchemaInvalidCalls = true;
            }
            // Measured deltas in the thread context are figures, which the
            // hosted request declares as the evidence category it admits.
            if (initialPlanningContext.hostedThreadCarriesMeasurement) {
                hostedTurn.messageDataCategories = REMOTE_EVIDENCE_AGENT_DATA_CATEGORIES;
            }
            const localWorkflowGrounding: LocalWorkflowGrounding = {
                keptCapabilityIds: planningContext.localWorkflowCapabilityIds,
            };
            if (authorityState.admittedWorkflow !== undefined) {
                localWorkflowGrounding.admittedCapabilityId = authorityState.admittedWorkflow.capabilityId;
            }
            const turn = await generateToolPlanningOutcome(
                systemPrompt,
                planningContext.message,
                phaseSchemas,
                signal,
                prompt,
                onProviderResult,
                streamIdentity,
                onProviderAttempt,
                directive,
                hostedTurn,
                planningContext.localMessage,
                localWorkflowGrounding
            );
            // Admit the complete turn before the loop can dispatch even its first safe read.
            if (turn.status === 'complete' && (readonly || phase !== 'planning')) {
                if (
                    turn.toolCalls.length === 0 ||
                    (turn.proposal !== undefined && turn.proposal !== null) ||
                    turn.toolCalls.some((call) => {
                        const schema = phaseSchemas.find((tool) => tool.function.name === call.name);
                        return schema === undefined || !matchesJsonSchema(call.arguments, schema.function.parameters);
                    })
                ) {
                    return {
                        status: 'rejected',
                        reason: readonly
                            ? 'Explain refused a tool turn outside its read-only profile.'
                            : 'Planning refused a tool turn outside its active phase.',
                    };
                }
            }
            return turn;
        },
    }).finally(() => transientRead?.dispose());
    return planningOutcome;
}
