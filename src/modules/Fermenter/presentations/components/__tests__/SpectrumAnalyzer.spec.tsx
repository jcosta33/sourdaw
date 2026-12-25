import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { contrastRatio, readThemeToken, THEMES } from '#/styles/testing/themeTokens';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { acquireFermenterTelemetry, resetFermenterTelemetry } from '../../../stores/fermenterTelemetryStore';
import { STALE_OUTPUT_MS } from '../../hooks/useOscillatorPicture';
import { drawSpectrum, type SpectrumPicture } from '../../renderers/drawSpectrum';
import { SpectrumAnalyzer } from '../SpectrumAnalyzer';

vi.mock('../../renderers/drawSpectrum', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../renderers/drawSpectrum')>()),
    drawSpectrum: vi.fn(),
}));

const DEVICE = 'device-spec';

/** The picture's size and surroundings, which jsdom does not have. */
const surroundings = {
    onScreen: true,
    forcedColors: false,
    visibilityObservers: new Set<(shown: boolean) => void>(),
    resizeObservers: new Set<() => void>(),
};

class ResizeObserverStub {
    constructor(private readonly callback: () => void) {}
    observe(): void {
        surroundings.resizeObservers.add(this.callback);
    }
    unobserve(): void {}
    disconnect(): void {
        surroundings.resizeObservers.delete(this.callback);
    }
}

class IntersectionObserverStub {
    private report: (shown: boolean) => void;
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
        this.report = (isIntersecting) => callback([{ isIntersecting }]);
    }
    observe(): void {
        surroundings.visibilityObservers.add(this.report);
        this.report(surroundings.onScreen);
    }
    disconnect(): void {
        surroundings.visibilityObservers.delete(this.report);
    }
}

function nextFrame(): void {
    act(() => {
        vi.advanceTimersByTime(16);
    });
}

const pictures = (): SpectrumPicture[] => vi.mocked(drawSpectrum).mock.calls.map(([, picture]) => picture);

function lastPicture(): SpectrumPicture {
    const picture = pictures().at(-1);
    if (!picture) {
        throw new Error('nothing was drawn');
    }
    return picture;
}

/** A sine of eight turns in one piece, which stands on the eighth frequency step. */
const tone = (amplitude = 1) =>
    Float32Array.from({ length: 128 }, (_, index) => amplitude * Math.sin((2 * Math.PI * 8 * index) / 128));

/** A started instrument: the store hands on what it receives at the next frame. */
function startInstrument() {
    const owner = acquireFermenterTelemetry(DEVICE);
    function send(scopeBuffer: Float32Array): void {
        act(() => owner.publish({ peakL: 0, peakR: 0, scopeBuffer, activeVoices: 1 }));
        // One frame for the store, one for the drawing.
        nextFrame();
        nextFrame();
    }
    return { send };
}

function renderSpectrum() {
    const view = render(<SpectrumAnalyzer deviceId={DEVICE} sampleRate={48_000} />);
    nextFrame();
    return view;
}

const picture = (name: 'Spectrum analyzer' | 'Spectrum, no sound') => screen.getByRole('img', { name });

beforeEach(() => {
    vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
    });
    Object.assign(surroundings, { onScreen: true, forcedColors: false });
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(700);
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(260);
    vi.stubGlobal('IntersectionObserver', IntersectionObserverStub);
    vi.stubGlobal('ResizeObserver', ResizeObserverStub);
    vi.stubGlobal('matchMedia', (query: string) => ({
        media: query,
        matches: query === '(forced-colors: active)' && surroundings.forcedColors,
        addEventListener: () => {},
        removeEventListener: () => {},
    }));
    resetResolvedTokenCache();
    vi.mocked(drawSpectrum).mockClear();
});

afterEach(() => {
    cleanup();
    resetFermenterTelemetry();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('SpectrumAnalyzer (Fermenter)', () => {
    it('fills its screen, which takes spare height and is never lower than 200px', () => {
        const { container } = renderSpectrum();
        const well = container.querySelector('[data-spectrum-display]');

        expect(well).toHaveClass('daw-screen', 'flex-1', 'min-h-[200px]');
        expect(picture('Spectrum, no sound')).toHaveClass('size-full');
    });

    it('draws empty axes and says there is no sound before the instrument sends anything', () => {
        renderSpectrum();

        expect(picture('Spectrum, no sound')).toBeInTheDocument();
        expect(lastPicture().levels).toBeNull();
        expect(['1 kHz', '10 kHz', '0 dB', '-30 dB', '-60 dB'].map((mark) => screen.getByText(mark))).toHaveLength(5);
        // The axis starts at 375 Hz at this rate.
        expect(screen.queryByText('100 Hz')).not.toBeInTheDocument();
    });

    it('stays empty for an empty piece', () => {
        renderSpectrum();

        startInstrument().send(new Float32Array(0));

        expect(picture('Spectrum, no sound')).toBeInTheDocument();
        expect(pictures().every((drawn) => drawn.levels === null)).toBe(true);
    });

    it('stays empty for a piece below the scale', () => {
        renderSpectrum();

        startInstrument().send(tone(0.00001));

        expect(picture('Spectrum, no sound')).toBeInTheDocument();
        expect(pictures().every((drawn) => drawn.levels === null)).toBe(true);
    });

    it('draws the levels of the latest piece as they are, without scaling to the loudest', () => {
        renderSpectrum();
        const instrument = startInstrument();

        instrument.send(tone(0.1));

        expect(picture('Spectrum analyzer')).toBeInTheDocument();
        expect(lastPicture().levels?.[8]).toBeCloseTo(-20, 3);
        expect(lastPicture().sampleRate).toBe(48_000);
        expect(lastPicture().axis).toEqual({ lowestHz: 375, highestHz: 20_000 });
    });

    it('empties the picture when the pieces stop coming', () => {
        renderSpectrum();
        startInstrument().send(tone());

        act(() => {
            vi.advanceTimersByTime(STALE_OUTPUT_MS);
        });
        nextFrame();

        expect(picture('Spectrum, no sound')).toBeInTheDocument();
        expect(lastPicture().levels).toBeNull();
    });

    it('does not take the piece that was there before it was shown', () => {
        startInstrument().send(tone());

        renderSpectrum();

        expect(picture('Spectrum, no sound')).toBeInTheDocument();
    });

    it('draws nothing while it cannot be seen', () => {
        surroundings.onScreen = false;
        renderSpectrum();

        startInstrument().send(tone());

        expect(drawSpectrum).not.toHaveBeenCalled();
    });

    it('draws once for several changes of size within one frame', () => {
        renderSpectrum();
        vi.mocked(drawSpectrum).mockClear();

        for (let change = 0; change < 3; change++) {
            for (const resized of surroundings.resizeObservers) {
                resized();
            }
        }
        nextFrame();

        expect(drawSpectrum).toHaveBeenCalledTimes(1);
    });

    it('draws in system colours without a fill under forced colours', () => {
        surroundings.forcedColors = true;

        renderSpectrum();

        expect(lastPicture()).toMatchObject({ stroke: 'CanvasText', grid: 'GrayText', fill: false });
    });

    it.each(THEMES)('keeps the marks at 4.5:1 and the line at 3:1 in the %s theme', (theme) => {
        renderSpectrum();
        const color = (name: string) => readThemeToken(theme, `--color-${name}`);

        for (const mark of ['1 kHz', '-30 dB']) {
            expect(screen.getByText(mark)).toHaveClass('text-screen-label');
        }
        expect(contrastRatio(color('screen-label'), color('screen'))).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(color('device-fermenter'), color('screen'))).toBeGreaterThanOrEqual(3);
    });
});
