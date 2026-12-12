import { describe, it, expect, vi, beforeEach } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';

import { resumeEngine } from '../resumeEngine';

const mocks = vi.hoisted(() => ({
    engineResume: vi.fn<() => Promise<void>>(),
}));

const audioEngine = {
    resume: mocks.engineResume,
};

describe('resumeEngine', () => {
    beforeEach(() => {
        fillAudioEngineToken(audioEngine as unknown as Parameters<typeof fillAudioEngineToken>[0]);
        vi.clearAllMocks();
    });

    it('should call the engine resume once and return its promise', async () => {
        const pending = Promise.resolve();
        mocks.engineResume.mockReturnValue(pending);

        const returned = resumeEngine();

        expect(mocks.engineResume).toHaveBeenCalledTimes(1);
        expect(returned).toBe(pending);
        await expect(returned).resolves.toBeUndefined();
    });

    it('should reject when the engine resume rejects', async () => {
        const failure = new Error('context refused to resume');
        mocks.engineResume.mockReturnValue(Promise.reject(failure));

        await expect(resumeEngine()).rejects.toBe(failure);
    });
});
