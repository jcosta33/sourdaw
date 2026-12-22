import { act, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { defaultTrackState, trackStore, type Track } from '#/modules/Arrangement/stores';
import { analyzeClipPitch } from '#/modules/Knead/useCases';

import { KneadEditor } from '../KneadEditor';

vi.mock('#/modules/Knead/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Knead/useCases')>()),
    analyzeClipPitch: vi.fn(() => new Promise(() => {})),
}));

type ClipSource = { audioBufferId: string; fileId?: string };

function buildClip(source: ClipSource): Track['clips'][number] {
    return {
        id: 'clip-1',
        trackId: 'track-1',
        name: 'Vocal',
        startBeat: 0,
        endBeat: 4,
        type: 'audio',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#ff0000',
        locked: false,
        muted: false,
        ...source,
    };
}

function buildTrack(clip: Track['clips'][number]): Track {
    return {
        id: 'track-1',
        name: 'Vocals',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#ff0000',
        clips: [clip],
        devices: [{ id: 'knead-1', name: 'Knead', type: 'knead', bypassed: false, parameterValues: {} }],
        sends: [],
        midiFx: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
    };
}

function seedClipSource(source: ClipSource): void {
    trackStore.set({ ...defaultTrackState, tracks: [buildTrack(buildClip(source))] });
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
