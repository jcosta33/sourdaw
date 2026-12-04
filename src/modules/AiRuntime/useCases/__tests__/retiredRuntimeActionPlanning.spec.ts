import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type RuntimeAction } from '../../models/RuntimeAction';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { planAgentRun } from '../planAgentRun';
import { validateActions } from '../validateActions';

const { mockLogger } = vi.hoisted(() => ({
    mockLogger: {
        warn: vi.fn(),
        info: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
    },
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: mockLogger,
}));

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    sanitizeTrackSnapshot: vi.fn(),
    readMusicalRangeInputs: vi.fn(() => []),
    resolveEligibleClipWriteTarget: vi.fn<typeof import('#/modules/Arrangement/stores').resolveEligibleClipWriteTarget>(
        () => ({ status: 'ineligible' })
    ),
    trackStore: {
        get value() {
            return { tracks: [], selectedTrackId: null };
        },
    },
    vcaGroupStore: {
        get value() {
            return { groups: [] };
        },
    },
    markerStore: {
        get value() {
            return null;
        },
    },
    readMusicalRange: () => null,
    resolveEligibleDeviceWriteTarget: () => null,
}));

const RETIRED_TYPES = [
    'freezeTrack',
    'flattenTrack',
    'createCompGroup',
    'removeChordEvent',
    'setMidiOutput',
    'clearMidiOutput',
    'createAdjustmentLayer',
] as const;

const UNSUPPORTED_CAPABILITY = 'Provider proposed an unsupported application capability.';

function planActionOfType(type: string) {
    return planAgentRun({
        request: 'Apply the stored action.',
        revision: 'heads-1',
        actions: [{ type }],
        actionLabels: ['Apply the stored action'],
        scope: { targetIds: ['track-1'], targetRanges: [], protectedTargetIds: [], protectedRanges: [] },
        grants: {
            allowedOperationPrefixes: [type],
            create: false,
            delete: false,
            routing: false,
            tempo: false,
            master: false,
            file: false,
            audioUpload: false,
            remoteGeneration: false,
            autoCommit: false,
        },
        budgets: { limits: {}, consumed: {} },
        requiresConfirmation: true,
    });
}

describe('a plan naming a retired runtime action type', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    afterEach(() => {
        agentRunLifecycle.clear();
    });

    it.each(RETIRED_TYPES)('is rejected by planAgentRun as an unsupported capability for %s', (type) => {
        expect(planActionOfType(type)).toEqual({ status: 'rejected', reason: UNSUPPORTED_CAPABILITY });
    });

    it('does not reject an admitted action type as an unsupported capability', () => {
        expect(planActionOfType('unfreezeTrack')).not.toEqual({ status: 'rejected', reason: UNSUPPORTED_CAPABILITY });
    });

    it.each(RETIRED_TYPES)('is removed by validateActions with an unknown-type warning for %s', (type) => {
        const actions = [{ type }] as unknown as RuntimeAction[];

        expect(validateActions(actions)).toEqual([]);
        expect(mockLogger.warn).toHaveBeenCalledWith(`Unknown action type rejected: ${type}`);
    });
});
