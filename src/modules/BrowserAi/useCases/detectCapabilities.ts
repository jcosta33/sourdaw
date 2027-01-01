/**
 * Use case: Detect browser AI capabilities.
 *
 * Checks Chrome + WebGPU availability and updates the capability store.
 *
 * `measureInference` runs a real Kokoro render to produce the throughput figure
 * the WebGPU tier is derived from. It is expensive — a full model inference — so
 * callers opt in. Without it the report carries `not-requested` and the tier
 * reads `not-measured`, which is the honest answer rather than a grade.
 */

import { inject } from '#/infra/di/inject';
import { logger } from '#/infra/logger/appLogger';

import { WebGpuProbeTimeoutError } from '../models/WebGpuProbe';
import { detectCapabilities as detectCapabilitiesRepo } from '../repositories/capabilityDetector';
import {
    beginCapabilityDetection,
    settleCapabilityError,
    settleCapabilityReport,
    settleCapabilityTimedOut,
} from '../stores/capabilityStore';

type DetectCapabilitiesInput = { forceRefresh?: boolean; measureInference?: boolean };

let activeDetection: Promise<void> | null = null;

async function runCapabilityDetection(
    appLogger: typeof logger,
    repo: typeof detectCapabilitiesRepo,
    { forceRefresh, measureInference }: Required<DetectCapabilitiesInput>
): Promise<void> {
    const attempt = beginCapabilityDetection();
    try {
        const report = await repo({ forceRefresh, measureInference });
        settleCapabilityReport(attempt, report);
        appLogger.info(`[BrowserAi] Capability detection complete: ${report.capability} / ${report.webGpuTier}`);
    } catch (error) {
        if (error instanceof WebGpuProbeTimeoutError) {
            settleCapabilityTimedOut(attempt);
            appLogger.warn('[BrowserAi] Capability detection timed out — capability unknown');
        } else {
            const message = error instanceof Error ? error.message : String(error);
            settleCapabilityError(attempt, message);
            appLogger.error(new Error(`[BrowserAi] Capability detection failed: ${message}`));
        }
    }
}

export const detectCapabilities = inject({ logger, detectCapabilitiesRepo })(
    ({ logger, detectCapabilitiesRepo }) =>
        function detectCapabilities({
            forceRefresh = false,
            measureInference = false,
        }: DetectCapabilitiesInput = {}): Promise<void> {
            if (activeDetection !== null) {
                return activeDetection;
            }
            const run = runCapabilityDetection(logger, detectCapabilitiesRepo, {
                forceRefresh,
                measureInference,
            }).finally(() => {
                if (activeDetection === run) {
                    activeDetection = null;
                }
            });
            activeDetection = run;
            return run;
        }
);
