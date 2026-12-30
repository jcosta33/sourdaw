import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { DEFAULT_PATCH, type FermenterPatch } from '../../../models/FermenterPatch';
import { fermenterWaveLines } from '../../../models/FermenterWaveLines';
import { acquireFermenterTelemetry, resetFermenterTelemetry } from '../../../stores/fermenterTelemetryStore';
import { drawOscillatorLines, type OscillatorPicture } from '../../renderers/drawOscillatorLines';
import { OscillatorDisplay } from '../OscillatorDisplay';

vi.mock('../../renderers/drawOscillatorLines', () => ({ drawOscillatorLines: vi.fn() }));
vi.mock('../../../models/FermenterWaveLines', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../models/FermenterWaveLines')>();
    return { ...actual, fermenterWaveLines: vi.fn(actual.fermenterWaveLines) };
});

const DEVICE = 'fermenter-display';
const WAVETABLE = 0;
const ANALOG = 1;
const STRING = 3;
const SAMPLER = 6;

/** The picture's size and surroundings, which jsdom does not have. */
const surroundings = {
    width: 700,
    height: 260,
    onScreen: true,
    forcedColors: false,
    resizeObservers: new Set<() => void>(),
    visibilityObservers: new Set<(shown: boolean) => void>(),
    themeObservers: new Set<MutationObserver>(),
    queryListeners: new Set<() => void>(),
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

const RealMutationObserver = window.MutationObserver;
class MutationObserverSpy extends RealMutationObserver {
    override observe(target: Node, options?: MutationObserverInit): void {
        surroundings.themeObservers.add(this);
        super.observe(target, options);
    }
    override disconnect(): void {
        surroundings.themeObservers.delete(this);
        super.disconnect();
    }
}

function nextFrame(): void {
    act(() => {
        vi.advanceTimersByTime(16);
    });
}

function reportResize(): void {
    act(() => {
        for (const resized of surroundings.resizeObservers) {
            resized();
        }
    });
}

const pictures = (): OscillatorPicture[] => vi.mocked(drawOscillatorLines).mock.calls.map(([, picture]) => picture);

function lastPicture(): OscillatorPicture {
    const picture = pictures().at(-1);
    if (!picture) {
        throw new Error('nothing was drawn');
    }
    return picture;
}

const onParam = vi.fn();

function display(overrides: Partial<FermenterPatch> = {}, deviceId = DEVICE) {
    return <OscillatorDisplay deviceId={deviceId} patch={{ ...DEFAULT_PATCH, ...overrides }} onParam={onParam} />;
}

function renderDisplay(overrides: Partial<FermenterPatch> = {}) {
    const view = render(display(overrides));
    nextFrame();
    return view;
}

/** A piece whose samples all have one value, so a line can be told by it. */
const piece = (value: number) => new Float32Array(4).fill(value);

/** The value of each line, back first. */
const lineValues = () => lastPicture().lines.map((line) => Number(line[0]?.toFixed(3)));

const flat = Array.from({ length: 15 }, () => 0);

/** A started instrument: the store hands on what it receives at the next frame. */
function startInstrument(deviceId = DEVICE) {
    const owner = acquireFermenterTelemetry(deviceId);
    function send(scopeBuffer: Float32Array): void {
        act(() => owner.publish({ peakL: 0, peakR: 0, scopeBuffer, activeVoices: 1 }));
        // One frame for the store, one for the drawing.
        nextFrame();
        nextFrame();
    }
    send(piece(0.9));
    return { send, release: () => act(() => owner.release()) };
}

beforeEach(() => {
    vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
    });
    Object.assign(surroundings, { width: 700, height: 260, onScreen: true, forcedColors: false });
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(() => surroundings.width);
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(() => surroundings.height);
    vi.stubGlobal('ResizeObserver', ResizeObserverStub);
    vi.stubGlobal('IntersectionObserver', IntersectionObserverStub);
    vi.stubGlobal('MutationObserver', MutationObserverSpy);
    vi.stubGlobal('matchMedia', (query: string) => ({
        media: query,
        matches: query === '(forced-colors: active)' && surroundings.forcedColors,
        addEventListener: (_type: string, listener: () => void) => surroundings.queryListeners.add(listener),
        removeEventListener: (_type: string, listener: () => void) => surroundings.queryListeners.delete(listener),
    }));
    resetResolvedTokenCache();
    vi.mocked(drawOscillatorLines).mockClear();
    vi.mocked(fermenterWaveLines).mockClear();
    onParam.mockClear();
});

afterEach(() => {
    cleanup();
    act(() => {
        vi.runOnlyPendingTimers();
    });
    resetFermenterTelemetry();
    resetResolvedTokenCache();
    document.documentElement.removeAttribute('style');
    document.documentElement.removeAttribute('class');
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('OscillatorDisplay calculated lines', () => {
    it.each([
        ['Wavetable', 0],
        ['Analog', 1],
        ['FM', 2],
        ['Additive', 5],
    ])("hands the patch's own lines to the drawing for %s", async (_name, oscEngine) => {
        const actual = await vi.importActual<typeof import('../../../models/FermenterWaveLines')>(
            '../../../models/FermenterWaveLines'
        );
        const expected = actual.fermenterWaveLines({ ...DEFAULT_PATCH, oscEngine, warpMode: 1, warpAmount: 0.5 });

        renderDisplay({ oscEngine, warpMode: 1, warpAmount: 0.5 });

        expect(expected.kind).toBe('calculated');
        expect(lastPicture().lines).toEqual(expected.kind === 'calculated' ? expected.lines : null);
        expect(lastPicture()).toMatchObject({ width: 700, height: 260 });
    });

    it('calculates and draws once a frame however often the patch changes in it', () => {
        const view = renderDisplay();
        vi.mocked(drawOscillatorLines).mockClear();
        vi.mocked(fermenterWaveLines).mockClear();

        view.rerender(display({ warpAmount: 0.1, warpMode: 1 }));
        view.rerender(display({ warpAmount: 0.2, warpMode: 1 }));
        view.rerender(display({ warpAmount: 0.3, warpMode: 1 }));
        nextFrame();

        expect(fermenterWaveLines).toHaveBeenCalledTimes(1);
        expect(drawOscillatorLines).toHaveBeenCalledTimes(1);
        expect(vi.mocked(fermenterWaveLines).mock.calls[0]?.[0].warpAmount).toBe(0.3);
    });

    it('draws nothing again for a change the lines do not follow', () => {
        const view = renderDisplay();
        vi.mocked(drawOscillatorLines).mockClear();
        vi.mocked(fermenterWaveLines).mockClear();

        const frames = vi.spyOn(window, 'requestAnimationFrame');
        view.rerender(display({ filterCutoff: 300 }));
        expect(frames).not.toHaveBeenCalled();
        nextFrame();
        reportResize();
        nextFrame();

        expect(fermenterWaveLines).not.toHaveBeenCalled();
        expect(drawOscillatorLines).not.toHaveBeenCalled();
    });

    it('draws at the new size and pixel ratio without calculating again', () => {
        renderDisplay();
        vi.mocked(fermenterWaveLines).mockClear();
        vi.stubGlobal('devicePixelRatio', 2);
        surroundings.width = 300;

        reportResize();
        nextFrame();

        expect(lastPicture()).toMatchObject({ width: 300, height: 260, pixelRatio: 2 });
        const canvas = screen.getByRole('img');
        expect([canvas.getAttribute('width'), canvas.getAttribute('height')]).toEqual(['600', '520']);
        expect(fermenterWaveLines).not.toHaveBeenCalled();
    });

    it("draws in the theme's colours and again when the theme changes", async () => {
        const root = document.documentElement;
        root.style.setProperty('--color-screen', 'ground of one theme');
        root.style.setProperty('--color-device-fermenter', 'device of one theme');
        renderDisplay();
        expect(lastPicture()).toMatchObject({
            ground: 'ground of one theme',
            stroke: 'device of one theme',
            fade: true,
        });

        root.style.setProperty('--color-screen', 'ground of the other');
        root.style.setProperty('--color-device-fermenter', 'device of the other');
        root.classList.add('light');
        await act(async () => {});
        nextFrame();

        expect(lastPicture()).toMatchObject({ ground: 'ground of the other', stroke: 'device of the other' });
    });

    it('draws in system colours at full strength under forced colours', () => {
        surroundings.forcedColors = true;

        renderDisplay();

        expect(lastPicture()).toMatchObject({ ground: 'Canvas', stroke: 'CanvasText', fade: false });
    });

    it('keeps the drawing 1px free of the display’s edge', () => {
        renderDisplay();

        expect(screen.getByRole('img')).toHaveClass('[clip-path:inset(1px)]');
    });

    it('draws the analog square at its pulse width, and again when that changes', () => {
        const view = renderDisplay({ oscEngine: ANALOG, oscWaveform: 2, pulseWidth: 0.5 });
        const even = lastPicture().lines;

        view.rerender(display({ oscEngine: ANALOG, oscWaveform: 2, pulseWidth: 0.2 }));
        nextFrame();

        expect(lastPicture().lines).not.toEqual(even);
    });

    // The engine keeps a stored shape number within its four shapes, so one past the end plays the last.
    it('draws and names a stored shape past the end as the triangle the engine plays', () => {
        renderDisplay({ oscWaveform: 3 });
        const triangle = lastPicture().lines;
        cleanup();

        renderDisplay({ oscWaveform: 99 });

        expect(lastPicture().lines).toEqual(triangle);
        expect(screen.getByRole('img')).toHaveAccessibleName('Oscillator shape, Wavetable triangle');
    });
});

describe('OscillatorDisplay real output', () => {
    it.each([
        ['String', STRING],
        ['Granular', 4],
        ['Sampler', SAMPLER],
    ])('says the picture of %s is unavailable while nothing comes from the instrument', (_name, oscEngine) => {
        renderDisplay({ oscEngine });

        expect(screen.getByText('Output picture unavailable')).toBeInTheDocument();
        expect(screen.queryByRole('img')).not.toBeInTheDocument();
        expect(drawOscillatorLines).not.toHaveBeenCalled();
    });

    it.each([
        ['String', STRING],
        ['Granular', 4],
        ['Sampler', SAMPLER],
    ])('shows the pieces of %s, newest in front', (_name, oscEngine) => {
        const instrument = startInstrument();
        renderDisplay({ oscEngine });
        // The piece already there is of unknown age.
        expect(lineValues()).toEqual(flat);

        instrument.send(piece(0.1));
        instrument.send(piece(0.2));

        expect(lineValues()).toEqual([...flat.slice(2), 0.1, 0.2]);
        expect(screen.queryByText('Output picture unavailable')).not.toBeInTheDocument();
        expect(fermenterWaveLines).not.toHaveBeenCalled();
    });

    it('keeps the last fifteen pieces', () => {
        const instrument = startInstrument();
        renderDisplay({ oscEngine: STRING });

        for (let number = 1; number <= 17; number += 1) {
            instrument.send(piece(number / 100));
        }

        expect(lineValues()).toEqual(Array.from({ length: 15 }, (_, index) => (index + 3) / 100));
    });

    it('shows only the newest pieces where the picture is short, scaled by those alone', () => {
        surroundings.height = 131;
        const instrument = startInstrument();
        renderDisplay({ oscEngine: STRING });
        instrument.send(piece(2));

        for (let number = 1; number <= 9; number += 1) {
            instrument.send(piece(number / 100));
        }

        expect(lineValues()).toEqual(Array.from({ length: 9 }, (_, index) => (index + 1) / 100));
    });

    it('takes a piece once, and nothing when another instrument sends one', () => {
        const instrument = startInstrument();
        const other = startInstrument('another');
        renderDisplay({ oscEngine: STRING });
        instrument.send(piece(0.1));

        other.send(piece(0.5));

        expect(lineValues()).toEqual([...flat.slice(1), 0.1]);
    });

    it('scales all pieces together when one is louder than full, and leaves quiet ones small', () => {
        const instrument = startInstrument();
        renderDisplay({ oscEngine: STRING });
        instrument.send(piece(0.1));
        expect(lineValues().at(-1)).toBe(0.1);

        instrument.send(piece(2));

        expect(lineValues().slice(-2)).toEqual([0.05, 1]);
    });

    it('draws silence as flat lines', () => {
        const instrument = startInstrument();
        renderDisplay({ oscEngine: STRING });
        instrument.send(piece(0.4));

        for (let number = 0; number < 15; number += 1) {
            instrument.send(piece(0));
        }

        expect(lineValues()).toEqual(flat);
        expect(screen.getByRole('img')).toBeInTheDocument();
    });

    it('stops showing pieces once none has come for half a second', () => {
        const instrument = startInstrument();
        renderDisplay({ oscEngine: STRING });
        instrument.send(piece(0.4));

        act(() => {
            vi.advanceTimersByTime(400);
        });
        expect(lineValues().at(-1)).toBe(0.4);
        act(() => {
            vi.advanceTimersByTime(150);
        });

        expect(lineValues()).toEqual(flat);
    });

    it('drops the pieces when the device or the engine changes', () => {
        const instrument = startInstrument();
        const other = startInstrument('another');
        const view = renderDisplay({ oscEngine: STRING });
        instrument.send(piece(0.4));

        view.rerender(display({ oscEngine: SAMPLER }));
        nextFrame();
        expect(lineValues()).toEqual(flat);

        instrument.send(piece(0.3));
        view.rerender(display({ oscEngine: SAMPLER }, 'another'));
        nextFrame();
        expect(lineValues()).toEqual(flat);
        other.send(piece(0.2));
        expect(lineValues()).toEqual([...flat.slice(1), 0.2]);
    });

    it('says the picture is unavailable once the instrument is gone', () => {
        const instrument = startInstrument();
        renderDisplay({ oscEngine: STRING });
        instrument.send(piece(0.4));

        instrument.release();

        expect(screen.getByText('Output picture unavailable')).toBeInTheDocument();
    });

    it('draws the calculated lines again after an engine with real output', () => {
        const view = renderDisplay({ oscEngine: WAVETABLE });
        const calculated = lastPicture().lines;
        startInstrument();
        view.rerender(display({ oscEngine: STRING }));
        nextFrame();

        view.rerender(display({ oscEngine: WAVETABLE }));
        nextFrame();

        expect(lastPicture().lines).toEqual(calculated);
    });
});

describe('OscillatorDisplay while it cannot be seen', () => {
    function scroll(onScreen: boolean): void {
        surroundings.onScreen = onScreen;
        act(() => {
            for (const report of surroundings.visibilityObservers) {
                report(onScreen);
            }
        });
        nextFrame();
    }

    function showPage(state: DocumentVisibilityState): void {
        vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state);
        act(() => {
            document.dispatchEvent(new Event('visibilitychange'));
        });
        nextFrame();
    }

    it.each([
        ['off screen', () => scroll(false), () => scroll(true)],
        ['on a hidden page', () => showPage('hidden'), () => showPage('visible')],
    ])('neither calculates nor draws %s, and draws the latest once seen', (_where, hide, show) => {
        const view = renderDisplay();
        hide();
        vi.mocked(drawOscillatorLines).mockClear();
        vi.mocked(fermenterWaveLines).mockClear();

        view.rerender(display({ warpMode: 1, warpAmount: 0.6 }));
        nextFrame();
        expect(fermenterWaveLines).not.toHaveBeenCalled();
        expect(drawOscillatorLines).not.toHaveBeenCalled();
        show();

        expect(vi.mocked(fermenterWaveLines).mock.calls.at(-1)?.[0].warpAmount).toBe(0.6);
        expect(drawOscillatorLines).toHaveBeenCalledTimes(1);
    });

    it('takes no pieces off screen and starts flat when seen again', () => {
        const instrument = startInstrument();
        renderDisplay({ oscEngine: STRING });
        instrument.send(piece(0.4));
        scroll(false);
        vi.mocked(drawOscillatorLines).mockClear();

        instrument.send(piece(0.5));
        expect(drawOscillatorLines).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
        scroll(true);

        expect(lineValues()).toEqual(flat);
    });

    it('leaves no timer, frame, observer or listener after it is removed', () => {
        const instrument = startInstrument();
        const view = renderDisplay({ oscEngine: STRING });
        instrument.send(piece(0.4));
        // A frame still to be drawn, and the timer of the last piece.
        reportResize();
        expect(vi.getTimerCount()).toBeGreaterThan(1);
        expect(surroundings.resizeObservers.size).toBe(1);

        view.unmount();
        resetResolvedTokenCache();

        expect(vi.getTimerCount()).toBe(0);
        expect(surroundings.resizeObservers.size).toBe(0);
        expect(surroundings.visibilityObservers.size).toBe(0);
        expect(surroundings.themeObservers.size).toBe(0);
        expect(surroundings.queryListeners.size).toBe(0);
    });
});

describe('OscillatorDisplay words and keys', () => {
    it.each([
        [{ oscEngine: WAVETABLE, oscWaveform: 1 }, 'Oscillator shape, Wavetable saw'],
        [
            { oscEngine: ANALOG, oscWaveform: 2, warpMode: 5, warpAmount: 0.42 },
            'Oscillator shape, Analog square, Formant warp 42%',
        ],
        [{ oscEngine: WAVETABLE, oscWaveform: 0, warpMode: 1, warpAmount: 0.001 }, 'Oscillator shape, Wavetable sine'],
        // Above 0.001 as written, and 0.001 in the single precision the engine receives.
        [
            { oscEngine: WAVETABLE, oscWaveform: 1, warpMode: 1, warpAmount: 0.00100000001 },
            'Oscillator shape, Wavetable saw',
        ],
        [
            { oscEngine: WAVETABLE, oscWaveform: 3, warpMode: 0, warpAmount: 0.5 },
            'Oscillator shape, Wavetable triangle',
        ],
        [{ oscEngine: 2, warpMode: 6, warpAmount: 1 }, 'Oscillator shape, FM, Fold warp 100%'],
        [{ oscEngine: 5 }, 'Oscillator shape, Additive'],
    ])('names the picture of %o "%s"', (overrides, name) => {
        renderDisplay(overrides);

        expect(screen.getByRole('img')).toHaveAccessibleName(name);
    });

    it('names real output as recent output', () => {
        startInstrument();

        renderDisplay({ oscEngine: STRING, warpMode: 1, warpAmount: 0.5 });

        expect(screen.getByRole('img')).toHaveAccessibleName('Recent output, String');
    });

    it('prints the layer and engine', () => {
        renderDisplay({ activeLayer: 2, oscEngine: ANALOG });

        expect(screen.getByText('Layer 3')).toBeInTheDocument();
        expect(screen.getByText('Analog')).toBeInTheDocument();
    });

    it.each([
        [{ oscEngine: WAVETABLE, unisonVoices: 16, unisonDetune: 40 }, '16 voices, 40 ct'],
        [{ oscEngine: ANALOG, unisonVoices: 2, unisonDetune: 40 }, '2 voices, 40 ct'],
        [{ oscEngine: ANALOG, unisonVoices: 40, unisonDetune: 7 }, '16 voices, 7 ct'],
    ])('prints the voices of %o', (overrides, text) => {
        renderDisplay(overrides);

        expect(screen.getByText(text)).toBeInTheDocument();
    });

    // One unison voice would read as the number of notes sounding, which the tab row counts.
    it.each([WAVETABLE, ANALOG])('prints no voices for engine %s with a single unison voice', (oscEngine) => {
        renderDisplay({ oscEngine, unisonVoices: 1 });

        expect(screen.queryByText(/voice/u)).not.toBeInTheDocument();
    });

    it.each([2, STRING, 4, 5, SAMPLER])('prints no voices for engine %s, which has no unison', (oscEngine) => {
        renderDisplay({ oscEngine, unisonVoices: 4 });

        expect(screen.queryByText(/voice/u)).not.toBeInTheDocument();
    });

    const keys = () => within(screen.getByRole('group', { name: 'Oscillator waveform' })).getAllByRole('button');

    it('has one key for each wave shape, the chosen one pressed', () => {
        renderDisplay({ oscWaveform: 2 });

        expect(keys().map((key) => key.textContent)).toEqual(['Sine', 'Saw', 'Square', 'Triangle']);
        expect(keys().map((key) => key.getAttribute('aria-pressed'))).toEqual(['false', 'false', 'true', 'false']);
    });

    it.each([
        ['Sine', 0],
        ['Saw', 1],
        ['Square', 2],
        ['Triangle', 3],
    ])('writes the %s key as shape %s, once', (name, shape) => {
        renderDisplay();

        fireEvent.click(screen.getByRole('button', { name }));

        expect(onParam).toHaveBeenCalledExactlyOnceWith('oscWaveform', shape);
    });

    it.each([WAVETABLE, ANALOG])('gives the keys of engine %s no reason and draws them in full', (oscEngine) => {
        renderDisplay({ oscEngine });

        for (const key of keys()) {
            expect(key).not.toHaveAttribute('aria-describedby');
            expect(key.querySelector('svg')).not.toHaveClass('opacity-45');
        }
    });

    it.each([2, STRING, 4, 5, SAMPLER])(
        'dims the keys of engine %s with a reason and still writes a choice',
        (oscEngine) => {
            renderDisplay({ oscEngine });

            for (const key of keys()) {
                expect(key).toHaveAccessibleDescription('Only Wavetable and Analog use the wave shape.');
                expect(key.querySelector('svg')).toHaveClass('opacity-45');
                expect(key).toBeEnabled();
            }
            fireEvent.click(keys()[3]!);

            expect(onParam).toHaveBeenCalledExactlyOnceWith('oscWaveform', 3);
        }
    );
});
