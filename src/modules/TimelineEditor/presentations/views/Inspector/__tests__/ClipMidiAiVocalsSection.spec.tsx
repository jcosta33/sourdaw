import { type ReactElement } from 'react';

import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { KOKORO_MODEL_ENTRY } from '#/modules/BrowserAi/useCases';

import { ClipMidiAiVocalsSection } from '../clipMidiAi/ClipMidiAiVocalsSection';
import { useClipMidiAiPanelState } from '../clipMidiAi/useClipMidiAiPanelState';

import type { Clip } from '../../../../models/TrackViewTypes';
import type { ClipMidiAiActions } from '../clipMidiAi/clipMidiAiActions';

const clip: Clip = {
    id: 'clip-1',
    type: 'midi',
    name: 'Melody',
    trackId: 'track-1',
    startBeat: 0,
    endBeat: 4,
    fadeInBeats: 0,
    fadeOutBeats: 0,
    gain: 1,
    color: '#ff0000',
    locked: false,
    muted: false,
};

const actions: ClipMidiAiActions = {
    handleGenerateVariations: vi.fn(),
    handleDownloadKokoro: vi.fn(),
    handleRenderDdsp: vi.fn(),
    handlePreviewVoice: vi.fn(),
    handleRenderSinging: vi.fn(),
};

/** The panel's Sung mode has no live way in, so the section is handed that state directly. */
const RenderingSungVocal = (): ReactElement => {
    const panel = useClipMidiAiPanelState(clip);
    const part = { ...KOKORO_MODEL_ENTRY, status: 'ready' as const, downloadProgress: 1 };
    return (
        <ClipMidiAiVocalsSection
            actions={actions}
            panel={{
                ...panel,
                vocalMode: 'sung',
                vocoderStatus: 'ready',
                isRenderingSvs: true,
                voicebanks: [
                    {
                        id: 'voicebank-1',
                        name: 'Test voice',
                        language: 'en',
                        license: 'Apache-2.0',
                        attribution: 'test',
                        totalSizeBytes: 1,
                        status: 'ready',
                        downloadProgress: 1,
                        models: { linguistic: part, dur: part, pitch: part, variance: part, acoustic: part },
                    },
                ],
            }}
        />
    );
};

describe('ClipMidiAiVocalsSection', () => {
    it('keeps the progress word readable while a sung vocal renders', () => {
        render(<RenderingSungVocal />);

        expect(screen.getByText('Rendering…')).toHaveClass('text-text-secondary!');
    });
});
