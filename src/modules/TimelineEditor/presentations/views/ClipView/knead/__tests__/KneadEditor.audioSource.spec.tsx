import { act, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ClipDummy } from '#/modules/Arrangement/__tests__/ClipDummy';
import { TrackDummy } from '#/modules/Arrangement/__tests__/TrackDummy';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { analyzeClipPitch } from '#/modules/Knead/useCases';

import { KneadEditor } from '../../KneadEditor';

vi.mock('#/modules/Knead/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Knead/useCases')>()),
    analyzeClipPitch: vi.fn(() => new Promise(() => {})),
}));

const kneadDevice = { id: 'knead-1', name: 'Knead', type: 'knead', bypassed: false, parameterValues: {} };

function seedClipSource(source: { audioBufferId: string; fileId?: string }): void {
    const clip = ClipDummy.create({ id: 'clip-1', ...source });
    trackStore.set({
        ...defaultTrackState,
        tracks: [TrackDummy.create({ devices: [kneadDevice], clips: [clip] })],
    });
}

describe('KneadEditor audio source', () => {
    afterEach(() => {
        // The editor is still mounted here: cleanup runs after this hook.
        act(() => trackStore.set(defaultTrackState));
    });

    it('analyses again when the clip gets another buffer or file', () => {
        seedClipSource({ audioBufferId: 'buffer-1' });
        render(<KneadEditor trackId="track-1" clipId="clip-1" />);
        expect(analyzeClipPitch).toHaveBeenCalledTimes(1);

        act(() => seedClipSource({ audioBufferId: 'buffer-2' }));
        expect(analyzeClipPitch).toHaveBeenCalledTimes(2);

        act(() => seedClipSource({ audioBufferId: 'buffer-2', fileId: 'render.wav' }));
        expect(analyzeClipPitch).toHaveBeenCalledTimes(3);
    });
});
