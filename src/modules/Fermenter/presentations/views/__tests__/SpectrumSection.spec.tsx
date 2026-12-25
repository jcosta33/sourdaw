import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { SpectrumSection } from '../SpectrumSection';

// A rate low enough that the axis reaches down to 100 Hz, so the mark tells that the engine's rate is used.
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getAudioSampleRate: () => 8000,
}));

describe('SpectrumSection', () => {
    it("names the spectrum, lays its axis out from the engine's sample rate and keeps the waveform under it", () => {
        render(<SpectrumSection deviceId="fermenter-section" />);
        const spectrum = screen.getByRole('group', { name: 'Spectrum' });

        expect(spectrum).toHaveClass('flex-1');
        expect(within(spectrum).getByRole('img', { name: 'Spectrum, no sound' })).toBeInTheDocument();
        expect(within(spectrum).getByText('100 Hz')).toBeInTheDocument();
        expect(within(spectrum).queryByText('10 kHz')).not.toBeInTheDocument();
        expect(screen.getByRole('heading', { name: 'Output waveform' })).toBeInTheDocument();
    });
});
