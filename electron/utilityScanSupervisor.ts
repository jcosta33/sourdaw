import { join } from 'node:path';

import { utilityProcess } from 'electron';

import { createScanSupervisor, type ScanSupervisor } from './scan.js';
import { buildScanWorkerEnv } from './security.js';
import { systemTimers } from './timers.js';

export type CreateUtilityScanSupervisorInput = {
    readonly addonPath: string;
    readonly scanWorkerCommand: string;
    readonly runtimeScopeEnv?: Readonly<Record<string, string>>;
};

/**
 * The plugin-scan supervisor, over a real `utilityProcess`.
 *
 * The adapter is here rather than in `scan.ts` so that the supervisor's logic —
 * single-flight, timeout, crash-is-a-failed-scan, next-scan-works — is testable
 * without an Electron process, and this is the only code that has to know what
 * Electron calls those two signals.
 */
export const createUtilityScanSupervisor = ({
    addonPath,
    scanWorkerCommand,
    runtimeScopeEnv,
}: CreateUtilityScanSupervisorInput): ScanSupervisor =>
    createScanSupervisor({
        timers: systemTimers,
        fork: () => {
            // `startNativeSurface` computes the leaf launch command once and
            // passes it here explicitly so the fork never re-reads colliding
            // override keys from `process.env`.
            const child = utilityProcess.fork(join(import.meta.dirname, 'scanWorker.js'), [], {
                env: buildScanWorkerEnv({
                    baseEnv: process.env,
                    addonPath,
                    scanWorkerCommand,
                    runtimeScopeEnv,
                }),
                stdio: 'ignore',
            });
            return {
                postMessage: (message) => child.postMessage(message),
                onMessage: (listener) => {
                    child.on('message', listener);
                },
                onExit: (listener) => {
                    child.on('exit', listener);
                },
                kill: () => {
                    child.kill();
                },
            };
        },
    });
