/**
 * The envelope picture: what it hands to the drawing, when it draws again, and what a drag on a handle writes.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isDragGestureActive } from '#/utils/UI/activeDragGesture';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { drawEnvelopes } from '../../renderers/drawEnvelopes';
import { EnvelopeDisplay, type EnvelopeName } from '../EnvelopeDisplay';
import { EnvelopeSection } from '../EnvelopeSection';

vi.mock('../../renderers/drawEnvelopes', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../renderers/drawEnvelopes')>();
    return { ...actual, drawEnvelopes: vi.fn() };
});

/** The picture's size and surroundings, which jsdom does not have. */
const surroundings = { onScreen: true, forcedColors: false };

class ResizeObserverStub {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
}

class IntersectionObserverStub {
    constructor(private readonly callback: (entries: { isIntersecting: boolean }[]) => void) {}
    observe(): void {
        this.callback([{ isIntersecting: surroundings.onScreen }]);
    }
    disconnect(): void {}
}

function nextFrame(): void {
    act(() => {
        vi.advanceTimersByTime(16);
    });
}

function lastDrawing() {
    const call = vi.mocked(drawEnvelopes).mock.calls.at(-1);
    if (!call) {
        throw new Error('nothing was drawn');
    }
    return { scene: call[1], frame: call[2] };
}

const AMP = { attack: 0.01, decay: 0.2, sustain: 0.7, release: 0.3 };
const FILTER = { attack: 0.05, decay: 0.3, sustain: 0, release: 0.3 };
/** What the store holds, which follows each write while the rendered props stay as they were. */
const stored = Object.assign({}, AMP);
const onChange = vi.fn((stage: keyof typeof AMP, value: number) => {
    stored[stage] = value;
});

function display(chosen: EnvelopeName = 'Amp', amp = AMP) {
    Object.assign(stored, chosen === 'Amp' ? amp : FILTER);
    return (
        <EnvelopeDisplay
            chosen={chosen}
            amp={amp}
            filter={FILTER}
            onChange={onChange}
            readStage={(stage) => stored[stage]}
        />
    );
}

function renderDisplay(chosen: EnvelopeName = 'Amp') {
    const view = render(display(chosen));
    nextFrame();
    return view;
}

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    Object.assign(surroundings, { onScreen: true, forcedColors: false });
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(500);
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(200);
    vi.stubGlobal('ResizeObserver', ResizeObserverStub);
    vi.stubGlobal('IntersectionObserver', IntersectionObserverStub);
    vi.stubGlobal('matchMedia', (query: string) => ({
        media: query,
        matches: query === '(forced-colors: active)' && surroundings.forcedColors,
        addEventListener: () => {},
        removeEventListener: () => {},
    }));
    resetResolvedTokenCache();
    vi.mocked(drawEnvelopes).mockClear();
    onChange.mockClear();
});

afterEach(() => {
    cleanup();
    resetResolvedTokenCache();
    document.documentElement.removeAttribute('style');
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('EnvelopeDisplay picture', () => {
    it('draws both envelopes, the chosen one as the one to drag, and names it', () => {
        renderDisplay('Amp');

        expect(lastDrawing().scene).toEqual({ chosen: AMP, other: FILTER });
        expect(screen.getByRole('img')).toHaveAccessibleName(
            'Envelopes, Amp envelope to drag: attack 10 ms, decay 200 ms, sustain 70%, release 300 ms'
        );
        expect(screen.getByText('Amp')).toHaveClass('text-device-fermenter');
        expect(screen.getByText('Filter')).toHaveClass('text-screen-label');
        for (const stage of ['Attack', 'Decay', 'Sustain', 'Release']) {
            expect(screen.getByText(stage)).toBeInTheDocument();
        }
    });

    it('swaps the two over when the filter envelope is chosen', () => {
        renderDisplay('Filter');

        expect(lastDrawing().scene).toEqual({ chosen: FILTER, other: AMP });
        expect(screen.getByText('Filter')).toHaveClass('text-device-fermenter');
        expect(screen.getByText('Amp')).toHaveClass('text-screen-label');
    });

    it('repaints for a changed value, and not for the same values again', () => {
        const view = renderDisplay();
        vi.mocked(drawEnvelopes).mockClear();

        view.rerender(display());
        nextFrame();
        expect(drawEnvelopes).not.toHaveBeenCalled();

        view.rerender(display('Amp', { ...AMP, decay: 1 }));
        nextFrame();
        expect(drawEnvelopes).toHaveBeenCalledTimes(1);
    });

    it('repaints for a changed theme colour', async () => {
        renderDisplay();

        await act(async () => {
            document.documentElement.style.setProperty('--color-device-fermenter', '#123456');
        });
        nextFrame();

        expect(lastDrawing().frame.accent).toBe('#123456');
    });

    it('draws in system colours without a fill under forced colours', () => {
        surroundings.forcedColors = true;
        renderDisplay();

        expect(lastDrawing().frame).toMatchObject({ accent: 'CanvasText', reference: 'GrayText', fill: false });
    });

    it('does not draw while it cannot be seen', () => {
        surroundings.onScreen = false;
        renderDisplay();

        expect(drawEnvelopes).not.toHaveBeenCalled();
    });
});

/** A press on a 500 by 200 picture. */
function press(x: number, y: number, button = 0): HTMLElement {
    const picture = screen.getByRole('img');
    picture.getBoundingClientRect = () => new DOMRect(0, 0, 500, 200);
    fireEvent.pointerDown(picture, { clientX: x, clientY: y, pointerId: 1, button });
    return picture;
}

const moveTo = (picture: HTMLElement, clientX: number, clientY: number) =>
    fireEvent.pointerMove(picture, { clientX, clientY, pointerId: 1 });

// Where AMP's handles stand on such a picture.
const ATTACK = { x: 48, y: 28 };
const DECAY = { x: 131, y: 74 };
const RELEASE = { x: 290, y: 180 };
/** A tenth of the widest a stage can be, so a tenth of its knob's sweep: 0.1 * 0.28 * 476. */
const TENTH = 13.328;

describe('EnvelopeDisplay drag', () => {
    it('writes nothing at the press or for a pointer that has not moved', () => {
        renderDisplay();
        // Beside the handle, within its reach: the value does not jump to the pointer.
        const picture = press(ATTACK.x + 10, ATTACK.y);
        moveTo(picture, ATTACK.x + 10, ATTACK.y);
        fireEvent.pointerUp(picture, { clientX: ATTACK.x + 10, clientY: ATTACK.y, pointerId: 1 });

        expect(onChange).not.toHaveBeenCalled();
    });

    it.each([
        ['attack', ATTACK, 0.023],
        ['decay', DECAY, 0.469],
        ['release', RELEASE, 0.754],
    ] as const)('moves the %s time from the held value as its knob turns', (stage, handle, time) => {
        renderDisplay();
        moveTo(press(handle.x, handle.y), handle.x + TENTH, handle.y);

        expect(onChange.mock.calls).toEqual([[stage, time]]);
    });

    it('moves the sustain up and down on the decay handle alone', () => {
        renderDisplay();
        // A tenth of the 152px from no level to full.
        moveTo(press(DECAY.x, DECAY.y), DECAY.x, DECAY.y - 15.2);

        expect(onChange.mock.calls).toEqual([['sustain', 0.8]]);
    });

    it.each([ATTACK, RELEASE])('leaves the sustain alone on the handle at $x', (handle) => {
        renderDisplay();
        moveTo(press(handle.x, handle.y), handle.x, handle.y - 50);

        expect(onChange).not.toHaveBeenCalled();
    });

    it.each([
        ['attack', ATTACK, 2000, 0, 5],
        ['attack', ATTACK, -2000, 0, 0.001],
        ['decay', DECAY, 2000, 0, 5],
        ['release', RELEASE, 2000, 0, 10],
        ['release', RELEASE, -2000, 0, 0.001],
        ['sustain', DECAY, 0, -2000, 1],
        ['sustain', DECAY, 0, 2000, 0],
    ] as const)('holds the %s to its knob’s range', (stage, handle, across, down, value) => {
        renderDisplay();
        moveTo(press(handle.x, handle.y), handle.x + across, handle.y + down);

        expect(onChange.mock.calls).toEqual([[stage, value]]);
    });

    it('keeps what it wrote on release, and lets go of Escape', () => {
        renderDisplay();
        const picture = press(ATTACK.x, ATTACK.y);
        fireEvent.pointerUp(picture, { clientX: ATTACK.x + TENTH, clientY: ATTACK.y, pointerId: 1 });
        fireEvent.lostPointerCapture(picture, { pointerId: 1 });
        moveTo(picture, 400, 100);

        expect(onChange.mock.calls).toEqual([['attack', 0.023]]);
        expect(isDragGestureActive()).toBe(false);
    });

    it.each([
        ['Escape', () => fireEvent.keyDown(window, { key: 'Escape' })],
        ['a cancelled pointer', (picture: HTMLElement) => fireEvent.pointerCancel(picture, { pointerId: 1 })],
        ['a lost capture', (picture: HTMLElement) => fireEvent.lostPointerCapture(picture, { pointerId: 1 })],
    ])('puts the held values back on %s', (_how, end) => {
        renderDisplay();
        const picture = press(DECAY.x, DECAY.y);
        moveTo(picture, DECAY.x + TENTH, DECAY.y - 15.2);

        end(picture);
        moveTo(picture, 400, 50);

        expect(onChange.mock.calls).toEqual([
            ['decay', 0.469],
            ['sustain', 0.8],
            ['decay', 0.2],
            ['sustain', 0.7],
        ]);
        expect(isDragGestureActive()).toBe(false);
    });

    it('puts a value back that the store bounded when it was written', () => {
        renderDisplay();
        onChange.mockImplementationOnce(() => {
            stored.attack = 0.02;
        });
        moveTo(press(ATTACK.x, ATTACK.y), ATTACK.x + TENTH, ATTACK.y);

        fireEvent.keyDown(window, { key: 'Escape' });

        expect(onChange.mock.calls).toEqual([
            ['attack', 0.023],
            ['attack', 0.01],
        ]);
    });

    it('writes nothing more when the picture goes away, and lets go of Escape', () => {
        const view = renderDisplay();
        const picture = press(ATTACK.x, ATTACK.y);
        moveTo(picture, ATTACK.x + TENTH, ATTACK.y);

        view.unmount();
        fireEvent.lostPointerCapture(picture, { pointerId: 1 });
        fireEvent.keyDown(window, { key: 'Escape' });

        expect(onChange.mock.calls).toEqual([['attack', 0.023]]);
        expect(isDragGestureActive()).toBe(false);
    });

    it.each([
        ['away from every handle', 250, 100, 0],
        ['with another button', ATTACK.x, ATTACK.y, 2],
    ])('does not start %s', (_where, x, y, button) => {
        renderDisplay();
        moveTo(press(x, y, button), x + 50, y - 20);

        expect(onChange).not.toHaveBeenCalled();
        expect(isDragGestureActive()).toBe(false);
    });
});

describe('the choice of envelope', () => {
    it('changes which one a drag writes', () => {
        const onAmpChange = vi.fn();
        const onFilterChange = vi.fn();
        render(
            <EnvelopeSection
                ampA={AMP.attack}
                ampD={AMP.decay}
                ampS={AMP.sustain}
                ampR={AMP.release}
                filterA={FILTER.attack}
                filterD={FILTER.decay}
                filterS={FILTER.sustain}
                filterR={FILTER.release}
                onAmpChange={onAmpChange}
                onFilterChange={onFilterChange}
                readPatchValue={() => 0}
            />
        );
        fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
        nextFrame();

        // The filter envelope's longer attack ends further right.
        moveTo(press(73, 28), 73 + TENTH, 28);

        expect(onFilterChange).toHaveBeenCalledWith('filterAttack', expect.any(Number));
        expect(onAmpChange).not.toHaveBeenCalled();
    });
});
