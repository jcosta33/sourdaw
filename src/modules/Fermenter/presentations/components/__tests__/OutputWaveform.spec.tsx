import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { contrastRatio, readThemeToken, THEMES } from '#/styles/testing/themeTokens';

import { createAnalyserFixture } from '../../../__tests__/analyserFixture';
import { advance, stubPictureSurroundings } from '../../../__tests__/pictureSurroundings';
import { drawWaveform, type WaveformPicture } from '../../renderers/drawWaveform';
import { OutputWaveform } from '../OutputWaveform';

vi.mock('../../renderers/drawWaveform', () => ({ drawWaveform: vi.fn() }));

let surroundings: ReturnType<typeof stubPictureSurroundings>;
let tap: ReturnType<typeof createAnalyserFixture>;

function lastPicture(): WaveformPicture {
    const picture = vi.mocked(drawWaveform).mock.calls.at(-1)?.[1];
    if (!picture) {
        throw new Error('nothing was drawn');
    }
    return picture;
}

function renderWaveform(props: Partial<Parameters<typeof OutputWaveform>[0]> = {}) {
    const view = render(<OutputWaveform analyser={tap.analyser} engineAvailable {...props} />);
    tap.context.currentTime += 0.032;
    advance(32);
    return view;
}

const picture = (name: string) => screen.getByRole('img', { name });

beforeEach(() => {
    surroundings = stubPictureSurroundings();
    tap = createAnalyserFixture();
    vi.mocked(drawWaveform).mockClear();
});

afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('OutputWaveform', () => {
    it('names a sounding waveform and shows 20 ms of it from a rising zero crossing', () => {
        tap.signal.samples = (index) => Math.sin((2 * Math.PI * (index + 0.5)) / 100);

        renderWaveform();

        expect(picture('Output waveform')).toBeInTheDocument();
        expect(screen.getByText('20 ms')).toBeInTheDocument();
        expect(lastPicture().samples).toHaveLength(960);
        expect(lastPicture().samples?.[0]).toBeCloseTo(Math.sin(Math.PI / 100), 5);
    });

    it('says there is no sound, and draws the line at zero only', () => {
        renderWaveform();

        expect(picture('Output waveform, no sound')).toBeInTheDocument();
        expect(lastPicture().samples).toBeNull();
    });

    it('says that there is no audio engine', () => {
        renderWaveform({ analyser: null, engineAvailable: false });

        expect(picture('Output waveform unavailable, no audio engine')).toBeInTheDocument();
    });

    it('is a screen that takes spare height and is never lower than 96px', () => {
        const { container } = renderWaveform();

        expect(container.querySelector('[data-waveform-display]')).toHaveClass('daw-screen', 'flex-1', 'min-h-[96px]');
    });

    it('draws in system colours under forced colours', () => {
        surroundings.forcedColors = true;

        renderWaveform();

        expect(lastPicture()).toMatchObject({ stroke: 'CanvasText', zero: 'GrayText' });
    });

    it('keeps the time mark from screen readers, which have the picture by its name', () => {
        renderWaveform();

        expect(screen.getByText('20 ms')).toHaveAttribute('aria-hidden', 'true');
        expect(picture('Output waveform, no sound')).toBeInTheDocument();
    });

    it('stands the time mark 12px in from the edge', () => {
        renderWaveform();

        expect(screen.getByText('20 ms')).toHaveClass('right-3');
    });

    it.each(THEMES)('keeps the time at 4.5:1 and the line at 3:1 in the %s theme', (theme) => {
        const color = (name: string) => readThemeToken(theme, `--color-${name}`);
        document.documentElement.style.setProperty('--color-device-fermenter', color('device-fermenter'));
        onTestFinished(() => {
            document.documentElement.style.removeProperty('--color-device-fermenter');
        });
        renderWaveform();

        expect(lastPicture().stroke).toBe(color('device-fermenter'));

        expect(screen.getByText('20 ms')).toHaveClass('text-screen-label');
        expect(contrastRatio(color('screen-label'), color('screen'))).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(color('device-fermenter'), color('screen'))).toBeGreaterThanOrEqual(3);
    });
});
