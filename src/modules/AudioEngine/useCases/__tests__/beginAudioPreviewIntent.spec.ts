import { describe, expect, it, vi } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';

import { beginAudioPreviewIntent } from '../beginAudioPreviewIntent';

describe('beginAudioPreviewIntent', () => {
    it('returns the intent the engine admits, calling it once with no arguments', () => {
        const intent = { signal: new AbortController().signal, isCurrent: () => true, release: vi.fn() };
        const engineBegin = vi.fn(() => intent);

        const begin = injectDependencies(beginAudioPreviewIntent, {
            audioEngine: { beginAudioPreviewIntent: engineBegin },
        });

        expect(begin()).toBe(intent);
        expect(engineBegin).toHaveBeenCalledTimes(1);
        expect(engineBegin).toHaveBeenCalledWith();
    });
});
