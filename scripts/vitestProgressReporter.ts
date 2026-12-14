import { captureProcessGroupOfPid } from './processSnapshot.ts';
import { recordVitestProgress, VITEST_PROGRESS_ENV } from './vitestProgressDiagnostics.ts';

import type { Reporter, TestCase, TestModule } from 'vitest/node';

/** The first failed module is observed before Vitest tears the runner down. */
function recordVitestModuleFailure(moduleId: string): void {
    if (!process.env[VITEST_PROGRESS_ENV]) {
        return;
    }
    try {
        const monotonicNs = process.hrtime.bigint().toString();
        const processGroup = captureProcessGroupOfPid(process.pid);
        recordVitestProgress('module-failure', moduleId, { monotonicNs, processGroup });
    } catch {
        // An unavailable diagnostic must not alter the test result.
    }
}

// Vitest loads custom reporters through their default export.
// oxlint-disable-next-line import/no-default-export
export default class VitestProgressReporter implements Reporter {
    private capturedFailure = false;
    private readonly inFlightModules = new Set<string>();

    onTestRunStart(): void {
        this.capturedFailure = false;
        this.inFlightModules.clear();
        recordVitestProgress('runner-start');
    }

    onTestModuleQueued(module: TestModule): void {
        recordVitestProgress('module-queued', module.moduleId);
        this.inFlightModules.add(module.moduleId);
        this.recordInFlightModules();
    }

    onTestModuleCollected(module: TestModule): void {
        recordVitestProgress('module-collected', module.moduleId);
    }

    onTestModuleEnd(module: TestModule): void {
        this.inFlightModules.delete(module.moduleId);
        this.recordInFlightModules();
        recordVitestProgress('module-ended', module.moduleId);
        if (this.capturedFailure || module.state() !== 'failed') {
            return;
        }
        this.capturedFailure = true;
        recordVitestModuleFailure(module.moduleId);
    }

    onTestRunEnd(): void {
        recordVitestProgress('run-end', `remaining=${this.inFlightModules.size}`);
    }

    /** Queued and not yet ended: the files a stalled run may be stuck in. */
    private recordInFlightModules(): void {
        recordVitestProgress('modules-in-flight', '', undefined, undefined, [...this.inFlightModules]);
    }

    onTestCaseResult(test: TestCase): void {
        try {
            const result = test.result();
            if (result.state !== 'failed') {
                return;
            }
            const errors = result.errors.slice(0, 5).map((error) => {
                return `${error.name ?? 'Error'}: ${error.message}\n${error.stack ?? ''}`.slice(0, 2048);
            });
            process.stderr.write(`vitest case failure: ${test.fullName.slice(0, 1024)}\n${errors.join('\n')}\n`);
        } catch {
            // An unavailable diagnostic must not alter the test result.
        }
    }

    onTestCaseReady(test: TestCase): void {
        recordVitestProgress('case-ready', test.fullName, undefined, {
            state: test.result().state,
            mode: test.options.mode,
        });
    }
}
