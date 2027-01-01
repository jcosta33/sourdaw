import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OutputLatencySection } from '../OutputLatencySection';

const mocks = vi.hoisted(() => ({
    readOutputFigures: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    readOutputFigures: mocks.readOutputFigures,
}));

const figures = {
    outputLatencyMs: 21.3,
    bufferMs: 10.7,
    bufferSamples: 512,
    deviceMs: 10.6,
    sampleRateHz: 48_000,
    latencyProfile: 'lowLatency',
};

/** Each figure as a screen reader meets it: the label, then the value. */
const readFacts = (): (string | null)[][] =>
    screen.queryAllByRole('term').map((term) => [term.textContent, term.nextElementSibling?.textContent ?? null]);

describe('OutputLatencySection', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        mocks.readOutputFigures.mockReset();
        mocks.readOutputFigures.mockReturnValue(figures);
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('shows every reported figure under its label', () => {
        render(<OutputLatencySection />);

        expect(screen.getByRole('group', { name: 'Reported by the audio engine' })).toBeInTheDocument();
        expect(readFacts()).toEqual([
            ['Output latency', '21.3ms'],
            ['Buffer, 512 samples', '10.7 ms'],
            ['Device', '10.6 ms'],
            ['Sample rate', '48 kHz'],
            ['Running profile', 'Low latency'],
        ]);
    });

    it('leaves out each figure the engine does not report', () => {
        mocks.readOutputFigures.mockReturnValue({
            ...figures,
            outputLatencyMs: null,
            bufferSamples: null,
            deviceMs: null,
            latencyProfile: null,
        });

        render(<OutputLatencySection />);

        expect(readFacts()).toEqual([
            ['Buffer', '10.7 ms'],
            ['Sample rate', '48 kHz'],
        ]);
    });

    it('draws no screen when the engine reports nothing', () => {
        mocks.readOutputFigures.mockReturnValue({
            outputLatencyMs: null,
            bufferMs: null,
            bufferSamples: null,
            deviceMs: null,
            sampleRateHz: null,
            latencyProfile: null,
        });

        const { container } = render(<OutputLatencySection />);

        expect(container).toBeEmptyDOMElement();
    });

    it('follows the engine while it is mounted and stops reading once it is gone', () => {
        const { unmount } = render(<OutputLatencySection />);
        mocks.readOutputFigures.mockReturnValue({ ...figures, outputLatencyMs: 42 });

        act(() => {
            vi.advanceTimersByTime(1_000);
        });
        expect(readFacts()[0]).toEqual(['Output latency', '42.0ms']);

        unmount();
        const readsBefore = mocks.readOutputFigures.mock.calls.length;
        vi.advanceTimersByTime(5_000);
        expect(mocks.readOutputFigures).toHaveBeenCalledTimes(readsBefore);
    });
});
