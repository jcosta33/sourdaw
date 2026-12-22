import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { analyzeClipPitch } from '#/modules/Knead/useCases';

import { useTracks } from '../../../../hooks/useTracks';
import { KneadEditor } from '../../KneadEditor';

vi.mock('#/modules/Knead/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Knead/useCases')>()),
    analyzeClipPitch: vi.fn(() => new Promise(() => {})),
}));

vi.mock('../../../../hooks/useTracks', () => ({ useTracks: vi.fn() }));

function showClip(source: { audioBufferId?: string; fileId?: string }): void {
    vi.mocked(useTracks).mockReturnValue({
        tracks: [{ id: 'track-1', devices: [{ type: 'knead' }], clips: [{ id: 'clip-1', ...source }] }],
    } as never);
}

describe('KneadEditor audio source', () => {
    it('analyses again when the clip gets another buffer or file', () => {
        showClip({ audioBufferId: 'buffer-1' });
        const view = render(<KneadEditor trackId="track-1" clipId="clip-1" />);
        expect(analyzeClipPitch).toHaveBeenCalledTimes(1);

        showClip({ audioBufferId: 'buffer-2' });
        view.rerender(<KneadEditor trackId="track-1" clipId="clip-1" />);
        expect(analyzeClipPitch).toHaveBeenCalledTimes(2);

        showClip({ audioBufferId: 'buffer-2', fileId: 'render.wav' });
        view.rerender(<KneadEditor trackId="track-1" clipId="clip-1" />);
        expect(analyzeClipPitch).toHaveBeenCalledTimes(3);
    });
});
