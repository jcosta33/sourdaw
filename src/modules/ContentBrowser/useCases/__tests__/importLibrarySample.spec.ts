import { describe, expect, it, vi } from 'vitest';

import { importLibrarySample } from '../importLibrarySample';

const mocks = vi.hoisted(() => ({ decode: vi.fn(), save: vi.fn() }));
vi.mock('#/modules/AudioEngine/useCases', async (original) => ({
    ...(await original<typeof import('#/modules/AudioEngine/useCases')>()),
    decodeAudioFileBuffer: mocks.decode,
}));
vi.mock('#/modules/SampleLibrary/useCases', async (original) => ({
    ...(await original<typeof import('#/modules/SampleLibrary/useCases')>()),
    importedSampleLibrary: () => ({ import: mocks.save }),
}));

describe('importLibrarySample', () => {
    it('does not save a source after authority expires during decode', async () => {
        let finish!: (buffer: { duration: number }) => void;
        mocks.decode.mockReturnValue(
            new Promise((resolve) => {
                finish = resolve;
            })
        );
        mocks.save.mockReset();
        let current = true;
        const pending = importLibrarySample(new File(['a'], 'kick.wav', { type: 'audio/wav' }), () => current);
        current = false;
        finish({ duration: 1 });
        await expect(pending).resolves.toEqual({ status: 'cancelled' });
        expect(mocks.save).not.toHaveBeenCalled();
    });
});
