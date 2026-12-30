import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { contrastRatio, readThemeToken, THEMES } from '#/styles/testing/themeTokens';

import { createAnalyserFixture } from '../../../__tests__/analyserFixture';
import { advance, stubPictureSurroundings } from '../../../__tests__/pictureSurroundings';
import { drawSpectrum, type SpectrumPicture } from '../../renderers/drawSpectrum';
import { SpectrumAnalyzer } from '../SpectrumAnalyzer';

vi.mock('../../renderers/drawSpectrum', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../renderers/drawSpectrum')>()),
    drawSpectrum: vi.fn(),
}));

/** What an analyser reads for a full-scale sine, before the correction. */
const FULL_SCALE_READING_DB = 20 * Math.log10(0.21);
const FRAME = 16;

let surroundings: ReturnType<typeof stubPictureSurroundings>;
let tap: ReturnType<typeof createAnalyserFixture>;

const pictures = (): SpectrumPicture[] => vi.mocked(drawSpectrum).mock.calls.map(([, picture]) => picture);

function lastPicture(): SpectrumPicture {
    const picture = pictures().at(-1);
    if (!picture) {
        throw new Error('nothing was drawn');
    }
    return picture;
}

/** Frames during which the context's clock runs, as it does while audio plays. */
function play(frames = 2): void {
    for (let frame = 0; frame < frames; frame++) {
        tap.context.currentTime += FRAME / 1000;
        advance(FRAME);
    }
}

function sound(level = 0): void {
    tap.signal.peaks.set(171, FULL_SCALE_READING_DB + level);
}

type Props = Partial<Parameters<typeof SpectrumAnalyzer>[0]>;

function spectrum(props: Props = {}) {
    return <SpectrumAnalyzer analyser={tap.analyser} engineAvailable sampleRate={48_000} {...props} />;
}

function renderSpectrum(props: Props = {}) {
    const view = render(spectrum(props));
    play();
    return view;
}

const picture = (name: string) => screen.getByRole('img', { name });

beforeEach(() => {
    surroundings = stubPictureSurroundings();
    tap = createAnalyserFixture();
    vi.mocked(drawSpectrum).mockClear();
});

afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('SpectrumAnalyzer (Fermenter)', () => {
    it('fills its screen, which takes spare height and is never lower than 200px', () => {
        const { container } = renderSpectrum();

        expect(container.querySelector('[data-spectrum-display]')).toHaveClass('daw-screen', 'flex-1', 'min-h-[200px]');
        expect(picture('Spectrum, no sound')).toHaveClass('size-full');
    });

    it('draws empty axes with all three frequencies marked while there is no analyser', () => {
        renderSpectrum({ analyser: null });

        expect(picture('Spectrum, no sound')).toBeInTheDocument();
        expect(lastPicture().levels).toBeNull();
        for (const mark of ['100 Hz', '1 kHz', '10 kHz', '0 dB', '-30 dB', '-60 dB']) {
            expect(screen.getByText(mark)).toBeInTheDocument();
        }
    });

    it('draws empty axes while the analyser reads nothing', () => {
        renderSpectrum();

        expect(tap.reads.getFloatFrequencyData).toHaveBeenCalled();
        expect(picture('Spectrum, no sound')).toBeInTheDocument();
        expect(lastPicture().levels).toBeNull();
    });

    it('says that there is no audio engine, over empty axes', () => {
        renderSpectrum({ analyser: null, engineAvailable: false });

        expect(picture('Spectrum unavailable, no audio engine')).toBeInTheDocument();
        expect(screen.queryByRole('img', { name: 'Spectrum, no sound' })).not.toBeInTheDocument();
        expect(screen.getByText('1 kHz')).toBeInTheDocument();
    });

    it('draws the levels of a known sine at their absolute height', () => {
        sound(-20);

        renderSpectrum();

        expect(picture('Spectrum analyzer')).toBeInTheDocument();
        expect(lastPicture().levels?.[171]).toBeCloseTo(-20, 3);
        expect(lastPicture().sampleRate).toBe(48_000);
        expect(lastPicture().axis).toEqual({ lowestHz: 20, highestHz: 20_000 });
    });

    it('draws nothing more while silence follows silence, and draws again when sound returns', () => {
        renderSpectrum();
        vi.mocked(drawSpectrum).mockClear();
        tap.reads.getFloatFrequencyData.mockClear();

        play(20);

        expect(tap.reads.getFloatFrequencyData).toHaveBeenCalled();
        expect(drawSpectrum).not.toHaveBeenCalled();

        sound();
        play(1);

        expect(lastPicture().levels).not.toBeNull();
    });

    it('empties the picture once when the sound stops', () => {
        sound();
        renderSpectrum();
        tap.signal.peaks.clear();
        vi.mocked(drawSpectrum).mockClear();

        play(5);

        expect(picture('Spectrum, no sound')).toBeInTheDocument();
        expect(pictures().map((drawn) => drawn.levels)).toEqual([null]);
    });

    it('stays empty for a sine below the bottom of the scale', () => {
        sound(-100);

        renderSpectrum();

        expect(picture('Spectrum, no sound')).toBeInTheDocument();
        expect(pictures().every((drawn) => drawn.levels === null)).toBe(true);
    });

    it('takes a clock that stands still for 500ms as no sound', () => {
        sound();
        renderSpectrum();

        advance(400);
        expect(picture('Spectrum analyzer')).toBeInTheDocument();
        advance(200);

        expect(picture('Spectrum, no sound')).toBeInTheDocument();
        expect(lastPicture().levels).toBeNull();
    });

    it('reads and draws once a frame', () => {
        sound();
        renderSpectrum();
        tap.reads.getFloatFrequencyData.mockClear();
        vi.mocked(drawSpectrum).mockClear();

        for (const resized of surroundings.resizeObservers) {
            resized();
            resized();
        }
        play(1);

        expect(tap.reads.getFloatFrequencyData).toHaveBeenCalledTimes(1);
        expect(drawSpectrum).toHaveBeenCalledTimes(1);
    });

    it('neither reads nor draws while it cannot be seen', () => {
        surroundings.onScreen = false;
        sound();

        renderSpectrum();

        expect(tap.reads.getFloatFrequencyData).not.toHaveBeenCalled();
        expect(drawSpectrum).not.toHaveBeenCalled();
    });

    it('draws in system colours without a fill under forced colours', () => {
        surroundings.forcedColors = true;

        renderSpectrum();

        expect(lastPicture()).toMatchObject({ stroke: 'CanvasText', grid: 'GrayText', fill: false });
    });

    it('keeps the axis marks from screen readers, which have the picture by its name', () => {
        renderSpectrum();

        for (const mark of ['100 Hz', '1 kHz', '10 kHz', '0 dB', '-30 dB', '-60 dB']) {
            expect(screen.getByText(mark)).toHaveAttribute('aria-hidden', 'true');
        }
        expect(picture('Spectrum, no sound')).toBeInTheDocument();
    });

    it('stands the level marks 12px in from the edge', () => {
        renderSpectrum();

        for (const mark of ['0 dB', '-30 dB', '-60 dB']) {
            expect(screen.getByText(mark)).toHaveClass('left-3');
        }
    });

    it.each(THEMES)('keeps the marks at 4.5:1 and the line at 3:1 in the %s theme', (theme) => {
        const color = (name: string) => readThemeToken(theme, `--color-${name}`);
        document.documentElement.style.setProperty('--color-device-fermenter', color('device-fermenter'));
        onTestFinished(() => {
            document.documentElement.style.removeProperty('--color-device-fermenter');
        });
        renderSpectrum();

        expect(lastPicture().stroke).toBe(color('device-fermenter'));

        for (const mark of ['1 kHz', '-30 dB']) {
            expect(screen.getByText(mark)).toHaveClass('text-screen-label');
        }
        expect(contrastRatio(color('screen-label'), color('screen'))).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(color('device-fermenter'), color('screen'))).toBeGreaterThanOrEqual(3);
    });
});
