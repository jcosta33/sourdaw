#!/usr/bin/env node

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { main } from './resource-guard/main.ts';

export {
    RESOURCE_ROOT_ENV,
    defaultAdmissionRoot,
    type DefaultAdmissionRootPorts,
} from './resourceGuardAdmissionRoot.ts';
export {
    pnpmScriptName,
    resolveDefaultMaxRssBytes,
    resolveVitestBudgetBytes,
    type ResourceProfile,
} from './resourceGuardBudgets.ts';
export { parseCgroupAvailableBytes, parseCgroupLimitBytes } from './resourceGuardCgroup.ts';
export { readGuardFailureReceipt } from './prContract.ts';
export {
    clearGuardFailureReceipt,
    clearGuardFailureReceiptIfUnchanged,
    writeGuardFailureReceipt,
    type ClearGuardFailureReceiptPorts,
    type ClearGuardFailureReceiptResult,
    type WriteGuardFailureReceiptPorts,
} from './guardFailureReceipt.ts';
export {
    parseWindowsProcessCensus,
    windowsProcessCensusArguments,
    windowsProcessStartedAtArguments,
} from './resourceGuardProcessStart.ts';
export { parseCliArgs } from './resource-guard/cli-args.ts';
export {
    RESOURCE_SESSION_ENV,
    type GuardTerminationDiagnostic,
    type GuardedCommandResult,
    type ResourceLock,
    type ResourceSession,
} from './resource-guard/contracts.ts';
export {
    detectAuthorLane,
    hasExplicitTarget,
    type DetectedLane,
} from './resource-guard/lane.ts';
export { acquireResourceLock } from './resource-guard/lock-state.ts';
export { main };
export {
    availableMemoryBytes,
    parseMemAvailableBytes,
} from './resource-guard/resource-bounds.ts';
export {
    parsePsProcessCensus,
    psSamplingArgs,
    psStartTimeEnvironment,
} from './resource-guard/process-census.ts';
export {
    reservationIsLive,
    reservationProcessTree,
    reservationRssBytes,
    staleUnreadableReservationMs,
} from './resource-guard/reservations.ts';
export type { RecoverGuardFailureReceiptPorts } from './resource-guard/receipt.ts';
export { runGuardedCommand } from './resource-guard/run-command.ts';
export { emitGuardedResult } from './resource-guard/run-result.ts';
export { enterResourceSession } from './resource-guard/session-admission.ts';

const invokedPath = process.argv[1] === undefined ? '' : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
    process.exitCode = await main();
}
