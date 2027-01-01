import { pendingEffectContinuationFunctions } from './agentRunLifecycle/pendingEffectContinuation';
import { pendingEffectManualReviewFunctions } from './agentRunLifecycle/pendingEffectManualReview';
import { preparedStemImportFunctions } from './agentRunLifecycle/preparedStemImport';
import { runCreationBudgetFunctions } from './agentRunLifecycle/runCreationBudget';
import { runEvidenceFunctions } from './agentRunLifecycle/runEvidence';
import { runFoundationFunctions } from './agentRunLifecycle/runFoundation';
import { runReceiptSagaFunctions } from './agentRunLifecycle/runReceiptSaga';
import { runWorkLeaseFunctions } from './agentRunLifecycle/runWorkLease';

export type { CreateAgentRunResult } from './agentRunLifecycle/runCreationBudget';

const {
    discardPreparedAgentRunPendingEffectContinuation,
    failAgentRunPendingEffectContinuation,
    getAgentRunPendingEffectRecovery,
    prepareAgentRunPendingEffectContinuation,
    recordAgentRunPendingEffectContinuation,
} = pendingEffectContinuationFunctions;
const {
    completeAgentRunPendingEffectContinuation,
    recordAgentRunCommittedWork,
    recordAgentRunSagaCompensation,
    requireAgentRunPendingEffectManualRepair,
    settleAgentRunPendingEffectManualReview,
} = pendingEffectManualReviewFunctions;
const {
    forgetAgentRunPreparedStemImportRecovery,
    forgetAgentRunTemporaryAsset,
    getAgentRunPreparedStemImportRecovery,
    prepareAgentRunTemporaryAssetCleanup,
    recordAgentRunPreparedStemImportRecovery,
    registerAgentRunTemporaryAsset,
    releaseAgentRunTemporaryAsset,
    requireAgentRunPreparedStemManualRepair,
    transferAgentRunPreparedStemImportResources,
} = preparedStemImportFunctions;
const { createAgentRun, reconcileAgentRunBudgetAttempt, reserveAgentRunBudget, reserveAgentRunBudgetBatch } =
    runCreationBudgetFunctions;
const {
    admitAgentRunApplicationToolEvidence,
    admitAgentRunPlan,
    rebindAgentRunMetricGoalState,
    recordAgentRunApplicationToolEvidence,
    recordAgentRunArtifact,
    recordAgentRunBatch,
    replaceAgentRunBatchAtomically,
    recordAgentRunDecision,
    recordAgentRunError,
    recordAgentRunPlan,
    recordAgentRunProviderUsage,
    updateAgentRunBatchStatus,
} = runEvidenceFunctions;
const {
    clearAgentRuns,
    getAgentRun,
    recordAgentRunContextEvidence,
    retryAgentRunPersistence,
    transitionAgentRunPhase,
} = runFoundationFunctions;
const { recordAgentRunCommittedRecoveryFailure, recordAgentRunReceiptSaga, recordAgentRunSagaStep } =
    runReceiptSagaFunctions;
const {
    acknowledgeAgentRunCancellation,
    cancelAgentRun,
    claimAgentRunDecisionResume,
    claimAgentRunWorkLease,
    getAgentRunCommandTerminalOutcome,
    recoverInterruptedAgentRunState,
    releaseAgentRunDecisionResumeClaim,
    requireAgentRunManualResume,
    retryAgentRunWorkLease,
    selectAgentRunDecisionAlternative,
    settleAgentRunWorkLease,
    settleAgentRunWorkLeaseAndTerminalize,
} = runWorkLeaseFunctions;

export const agentRunLifecycle = {
    acknowledgeCancellation: acknowledgeAgentRunCancellation,
    cancel: cancelAgentRun,
    clear: clearAgentRuns,
    claimDecisionResume: claimAgentRunDecisionResume,
    claimWorkLease: claimAgentRunWorkLease,
    create: createAgentRun,
    get: getAgentRun,
    getCommandTerminalOutcome: getAgentRunCommandTerminalOutcome,
    getPendingEffectRecovery: getAgentRunPendingEffectRecovery,
    getPreparedStemImportRecovery: getAgentRunPreparedStemImportRecovery,
    forgetTemporaryAsset: forgetAgentRunTemporaryAsset,
    transferPreparedStemImportResources: transferAgentRunPreparedStemImportResources,
    forgetPreparedStemImportRecovery: forgetAgentRunPreparedStemImportRecovery,
    recordArtifact: recordAgentRunArtifact,
    recordBatch: recordAgentRunBatch,
    replaceBatchAtomically: replaceAgentRunBatchAtomically,
    recordCommittedWork: recordAgentRunCommittedWork,
    recordCommittedRecoveryFailure: recordAgentRunCommittedRecoveryFailure,
    recordReceiptSaga: recordAgentRunReceiptSaga,
    recordContextEvidence: recordAgentRunContextEvidence,
    recordError: recordAgentRunError,
    recordPendingEffectContinuation: recordAgentRunPendingEffectContinuation,
    preparePendingEffectContinuation: prepareAgentRunPendingEffectContinuation,
    discardPreparedPendingEffectContinuation: discardPreparedAgentRunPendingEffectContinuation,
    failPendingEffectContinuation: failAgentRunPendingEffectContinuation,
    requirePendingEffectManualRepair: requireAgentRunPendingEffectManualRepair,
    completePendingEffectContinuation: completeAgentRunPendingEffectContinuation,
    settlePendingEffectManualReview: settleAgentRunPendingEffectManualReview,
    recordSagaStep: recordAgentRunSagaStep,
    recordSagaCompensation: recordAgentRunSagaCompensation,
    admitApplicationToolEvidence: admitAgentRunApplicationToolEvidence,
    admitPlan: admitAgentRunPlan,
    recordApplicationToolEvidence: recordAgentRunApplicationToolEvidence,
    recordPlan: recordAgentRunPlan,
    rebindMetricGoalState: rebindAgentRunMetricGoalState,
    recordDecision: recordAgentRunDecision,
    recordProviderUsage: recordAgentRunProviderUsage,
    recordPreparedStemImportRecovery: recordAgentRunPreparedStemImportRecovery,
    reconcileBudgetAttempt: reconcileAgentRunBudgetAttempt,
    recoverInterruptedState: recoverInterruptedAgentRunState,
    reserveBudget: reserveAgentRunBudget,
    reserveBudgetBatch: reserveAgentRunBudgetBatch,
    selectDecisionAlternative: selectAgentRunDecisionAlternative,
    releaseDecisionResumeClaim: releaseAgentRunDecisionResumeClaim,
    releaseTemporaryAsset: releaseAgentRunTemporaryAsset,
    prepareTemporaryAssetCleanup: prepareAgentRunTemporaryAssetCleanup,
    registerTemporaryAsset: registerAgentRunTemporaryAsset,
    requireManualResume: requireAgentRunManualResume,
    requirePreparedStemManualRepair: requireAgentRunPreparedStemManualRepair,
    retryWorkLease: retryAgentRunWorkLease,
    retryPersistence: retryAgentRunPersistence,
    settleWorkLease: settleAgentRunWorkLease,
    settleWorkLeaseAndTerminalize: settleAgentRunWorkLeaseAndTerminalize,
    transitionPhase: transitionAgentRunPhase,
    updateBatchStatus: updateAgentRunBatchStatus,
} as const;
