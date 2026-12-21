import { describe, expect, it, vi } from 'vitest';

import { registerPlanWithMeasurementsHooks } from './planWithMeasurementsFixture';
import { settleWarmVocalPlan } from './planWithMeasurementsOutcomeFixture';
import { planWarmVocalCase } from './planWithMeasurementsWarmPlanFixture';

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
        throw new Error('Unscripted measured plan provider request.');
    }),
}));

registerPlanWithMeasurementsHooks(audio);

const APPROVAL_MODES = [
    'matched',
    'contradicted',
    'render-failed',
    'two-recipes',
    'two-recipes-parameter-drift',
    'two-recipes-order-drift',
    'two-recipes-subset',
] as const;

describe('configured warm-vocal measurements under approval', () => {
    it.each(APPROVAL_MODES)(
        'keeps the real five-turn warm-vocal plan visible and verifies %s evidence',
        async (mode) => {
            const plan = await planWarmVocalCase(mode, audio);
            await settleWarmVocalPlan(plan, audio);
            expect(plan.planned.rejectionReason, JSON.stringify(plan.planned.applicationToolReceipts)).toBeUndefined();
            expect(plan.turns).toHaveLength(5);
        }
    );
});
