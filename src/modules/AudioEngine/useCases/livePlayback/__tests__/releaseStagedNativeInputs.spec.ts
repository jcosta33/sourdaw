/**
 * A staged native input whose release the engine refuses leaves the session
 * handle orphaned. Whatever live-hold release was owed to that session is
 * forgotten with it (#7685): the replacement session never held its claims.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { type createNativeLiveGraphBackend } from '../../../repositories/nativeGraph/createNativeLiveGraphBackend';
import { nativeLiveGraphSession } from '../nativeLiveGraphSessionState';
import { pendingLiveHoldMasks } from '../pendingLiveHoldReleaseState';
import { releaseStagedNativeInputs } from '../releaseStagedNativeInputs';

vi.mock('../startNativeEnginePlayheadFeed', () => ({ startNativeEnginePlayheadFeed: vi.fn() }));
vi.mock('../stopNativeEnginePlayheadFeed', () => ({ stopNativeEnginePlayheadFeed: vi.fn() }));
vi.mock('../watchNativeEngineLiveness', () => ({ startNativeEngineLivenessWatch: vi.fn() }));
vi.mock('../../trackAudioControls/setNativeCarriedTracks', () => ({ setNativeCarriedTracks: vi.fn() }));
vi.mock('#/infra/logger/appLogger', () => ({
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

function refusingBackend(): ReturnType<typeof createNativeLiveGraphBackend> {
    return {
        backendId: 'stub-backend',
        disposed: false,
        apply: vi.fn(async () => ({
            acceptance: 'rejected' as const,
            application: 'not-applied' as const,
            reason: 'engine-not-running',
        })),
        applyClapDetector: vi.fn(async () => ({
            acceptance: 'rejected' as const,
            application: 'not-applied' as const,
            reason: 'engine-not-running',
        })),
        applyVst3Detector: vi.fn(async () => ({
            acceptance: 'rejected' as const,
            application: 'not-applied' as const,
            reason: 'engine-not-running',
        })),
        rollAtFinalAdmission: vi.fn(),
        dispose: vi.fn(),
    };
}

describe('releaseStagedNativeInputs', () => {
    afterEach(() => {
        nativeLiveGraphSession.backend = null;
        nativeLiveGraphSession.orphanedBackend = null;
        nativeLiveGraphSession.inputMonitorTrackIds = [];
        pendingLiveHoldMasks.fill(0);
    });

    it('forgets the live-hold releases owed when a refused release orphans the session handle', async () => {
        pendingLiveHoldMasks[1] = 3;

        await expect(releaseStagedNativeInputs(refusingBackend(), ['track-1'])).resolves.toBe(false);

        expect(Array.from(pendingLiveHoldMasks)).toEqual(Array.from({ length: 16 }, () => 0));
    });
});
