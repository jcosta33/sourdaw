import { describe, expect, it, vi } from 'vitest';

import { registerComparativeRequestsHooks } from './comparativeRequestsFixture';
import { verifyComparativePreviewBranches } from './comparativeRequestsPreviewBranchesFixture';
import { verifyComparativePreviewOutcome } from './comparativeRequestsPreviewOutcomeFixture';
import { PREVIEW_MODES, createComparativePreviewScenario } from './comparativeRequestsPreviewScenarioFixture';

const audio = vi.hoisted(() => ({
    renderTrackSubgraphOffline: vi.fn(),
    renderOffline: vi.fn(),
    renderOfflineInput: vi.fn(),
    updateDeviceParam: vi.fn(),
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    ...audio,
}));
vi.mock('../llmOrchestration/inference', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../llmOrchestration/inference')>()),
    generateToolPlanningOutcome: vi.fn(async () => {
        throw new Error('Unscripted comparison provider request.');
    }),
}));

registerComparativeRequestsHooks(audio);

describe('actual current-preview comparison approval', () => {
    it.each(PREVIEW_MODES)(
        'verifies both real named subjects for %s instead of substituting reference baseline',
        async (mode) => {
            const scenario = await createComparativePreviewScenario(mode, audio);
            const outcome = await verifyComparativePreviewOutcome(scenario);
            if (outcome !== null) {
                await verifyComparativePreviewBranches(scenario, outcome);
            }
            expect(
                scenario.planned.rejectionReason,
                JSON.stringify(scenario.planned.applicationToolReceipts)
            ).toBeUndefined();
        }
    );
});
