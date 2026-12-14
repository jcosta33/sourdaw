import { beforeEach, describe, it, expect, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';

import { ensureAudioEngineInitialized } from '../ensureAudioEngineInitialized';
import { initializeAudioEngine } from '../initializeAudioEngine';

const { mocks } = vi.hoisted(() => {
    return {
        mocks: {
            initialize: vi.fn().mockResolvedValue(undefined),
            registerFaustDsp: vi.fn(),
        },
    };
});

const audioEngine = {
    initialize: mocks.initialize,
};

vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/PluginHost/useCases')>();
    return {
        ...actual,
        registerBuiltinFaustDSP: mocks.registerFaustDsp,
    };
});

describe('initializeAudioEngine', () => {
    beforeEach(() => {
        fillAudioEngineToken(audioEngine as unknown as Parameters<typeof fillAudioEngineToken>[0]);
        vi.clearAllMocks();
        mocks.initialize.mockResolvedValue(undefined);
    });

    it('shares worklet readiness without registering startup-only DSP hosts', async () => {
        const enrollment = Promise.withResolvers<void>();
        mocks.initialize.mockReturnValue(enrollment.promise);

        const readiness = ensureAudioEngineInitialized();
        expect(readiness).toBe(enrollment.promise);
        enrollment.resolve();
        await readiness;

        expect(mocks.initialize).toHaveBeenCalledOnce();
        expect(mocks.registerFaustDsp).not.toHaveBeenCalled();
    });

    it('initializes the engine and registers builtin DSP hosts', async () => {
        await initializeAudioEngine();

        expect(mocks.initialize).toHaveBeenCalledTimes(1);
        expect(mocks.registerFaustDsp).toHaveBeenCalledTimes(1);
    });

    it('does not register DSP hosts when engine initialization rejects', async () => {
        mocks.initialize.mockRejectedValueOnce(new Error('Audio engine has been disposed'));

        await expect(initializeAudioEngine()).rejects.toThrow('Audio engine has been disposed');

        expect(mocks.registerFaustDsp).not.toHaveBeenCalled();
    });
});
