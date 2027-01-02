import { beforeEach, describe, expect, it, vi } from 'vitest';

import { previewImportedSample } from '../previewImportedSample';

const mocks = vi.hoisted(() => ({ read: vi.fn(), decode: vi.fn(), notify: vi.fn() }));
vi.mock('#/modules/SampleLibrary/useCases', async (original) => ({
    ...(await original<typeof import('#/modules/SampleLibrary/useCases')>()),
    importedSampleLibrary: () => ({ read: mocks.read }),
}));
vi.mock('#/modules/AudioEngine/useCases', async (original) => ({
    ...(await original<typeof import('#/modules/AudioEngine/useCases')>()), decodeAudioFileBuffer: mocks.decode,
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notify }));

beforeEach(() => vi.resetAllMocks());

describe('imported preview', () => {
    it('plays the stored source through the admitted intent', async () => {
        const file = new File(['source'], 'kick.wav');
        const buffer = { duration: 1 };
        mocks.read.mockResolvedValue(file);
        mocks.decode.mockResolvedValue(buffer);
        const request = { isCurrent: () => true, play: vi.fn(), playFile: vi.fn(), stop: vi.fn(), signal: new AbortController().signal };
        const preview = { playingId: null, play: vi.fn(), playFile: vi.fn(), playTone: vi.fn(), stop: vi.fn(), library: { begin: () => request } };

        expect(previewImportedSample('imported:123', 'kick', preview)).toBe(true);
        await vi.waitFor(() => expect(request.play).toHaveBeenCalledWith('imported:123', buffer));
        expect(mocks.read).toHaveBeenCalledWith('imported:123');
        expect(preview.playTone).not.toHaveBeenCalled();
    });

    it('reports a missing source without playing a fallback', async () => {
        mocks.read.mockResolvedValue(null);
        const request = { isCurrent: () => true, play: vi.fn(), playFile: vi.fn(), stop: vi.fn(), signal: new AbortController().signal };
        const preview = { playingId: null, play: vi.fn(), playFile: vi.fn(), playTone: vi.fn(), stop: vi.fn(), library: { begin: () => request } };

        previewImportedSample('imported:123', 'kick', preview);
        await vi.waitFor(() => expect(mocks.notify).toHaveBeenCalledWith('Could not find "kick" in your imported library.', 'error'));
        expect(request.play).not.toHaveBeenCalled();
        expect(preview.playTone).not.toHaveBeenCalled();
    });
});
