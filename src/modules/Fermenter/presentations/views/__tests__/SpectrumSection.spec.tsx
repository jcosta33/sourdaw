import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { SpectrumSection } from '../SpectrumSection';

// A rate low enough that the axis stops below 10 kHz, so the marks tell that the engine's rate is used.
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getAudioSampleRate: () => 8000,
    isEngineAudioAvailable: () => true,
    getDeviceOutputNode: () => null,
}));

describe('SpectrumSection', () => {
    it('gives the spectrum two parts of the spare height and the waveform one, each with its name', () => {
        render(<SpectrumSection deviceId="fermenter-section" />);
        const spectrum = screen.getByRole('group', { name: 'Spectrum' });
        const waveform = screen.getByRole('group', { name: 'Waveform' });

        expect(spectrum).toHaveClass('grow-2');
        expect(waveform).toHaveClass('grow');
        expect(within(spectrum).getByRole('img', { name: 'Spectrum, no sound' })).toBeInTheDocument();
        expect(within(waveform).getByRole('img', { name: 'Output waveform, no sound' })).toBeInTheDocument();
        expect(within(spectrum).getByText('1 kHz')).toBeInTheDocument();
        expect(within(spectrum).queryByText('10 kHz')).not.toBeInTheDocument();
    });
});
