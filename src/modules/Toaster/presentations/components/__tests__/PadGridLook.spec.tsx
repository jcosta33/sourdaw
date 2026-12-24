import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createDefaultKit, type PadState } from '../../../models/ToasterKit';
import { PadGrid } from '../PadGrid';

type Light = { pad: string | null; keyframes: Keyframe[] };

const lit: Light[] = [];

function pads(changes: Record<number, Partial<PadState>> = {}): PadState[] {
    return createDefaultKit().pads.map((pad, index) => ({ ...pad, name: `P${index}`, ...changes[index] }));
}

function renderPads(changes: Record<number, Partial<PadState>> = {}, chosen = 0): void {
    render(<PadGrid pads={pads(changes)} selectedIndex={chosen} onSelectPad={vi.fn()} onTriggerPad={vi.fn()} />);
}

function pad(index: number): HTMLElement {
    return screen.getByTestId(`toaster-pad-${index}`);
}

function light(index: number): HTMLElement {
    const element = pad(index).querySelector<HTMLElement>('[data-pad-light]');
    if (!element) {
        throw new Error(`Pad ${index} has no element`);
    }
    return element;
}

function strike(index: number): void {
    fireEvent.mouseDown(pad(index), { button: 0 });
}

beforeEach(() => {
    lit.length = 0;
    Object.defineProperty(HTMLElement.prototype, 'animate', {
        configurable: true,
        value: function animate(this: HTMLElement, keyframes: Keyframe[]) {
            lit.push({ pad: this.getAttribute('data-pad-light'), keyframes });
            return { cancel: vi.fn() };
        },
    });
});

afterEach(() => {
    Reflect.deleteProperty(HTMLElement.prototype, 'animate');
    vi.useRealTimers();
    vi.mocked(window.matchMedia).mockClear();
});

describe('a struck pad', () => {
    it('is pressed in for the moment of the hit', () => {
        vi.useFakeTimers();
        renderPads();
        expect(pad(1)).not.toHaveAttribute('data-struck');

        strike(1);
        expect(pad(1)).toHaveAttribute('data-struck', 'true');
        expect(pad(0)).not.toHaveAttribute('data-struck');

        act(() => {
            vi.advanceTimersByTime(120);
        });
        expect(pad(1)).not.toHaveAttribute('data-struck');
    });

    it('lights its element to full strength and fades it, leaving the face and text as they were', () => {
        renderPads();
        const resting = { className: pad(1).className, style: pad(1).getAttribute('style') };

        strike(1);

        expect(lit).toEqual([{ pad: '1', keyframes: [{ opacity: 1, offset: 0 }] }]);
        expect(pad(1).className).toBe(resting.className);
        expect(pad(1).getAttribute('style')).toBe(resting.style);
    });

    it('lights and goes out without a fade when reduced motion is asked for', () => {
        renderPads();
        const answer = window.matchMedia('(prefers-reduced-motion: reduce)');
        vi.mocked(window.matchMedia).mockReturnValueOnce({ ...answer, matches: true });

        strike(1);

        expect(lit).toEqual([{ pad: '1', keyframes: [{ opacity: 1 }, { opacity: 1 }] }]);
    });

    it('keeps a muted pad dark and says so', () => {
        renderPads({ 1: { muted: true } });

        strike(1);

        expect(lit).toEqual([]);
        expect(light(1).style.opacity).toBe('0');
        expect(light(2).style.opacity).toBe('0.08');
        expect(pad(1)).toHaveTextContent('Mute');
    });

    it("keeps a pad silenced by another pad's solo dark", () => {
        renderPads({ 2: { soloed: true } });

        strike(1);
        strike(2);

        expect(lit.map((entry) => entry.pad)).toEqual(['2']);
    });
});

describe("a pad's words", () => {
    it('names the engine in words and keeps the stored name in the title', () => {
        renderPads({ 0: { engineType: 'hihat-fm-closed' } });

        const engine = pad(0).querySelector('[data-pad-engine]');
        expect(engine).toHaveTextContent(/^Closed$/);
        expect(engine).toHaveAttribute('title', 'hihat-fm-closed');
    });

    it('draws the chosen pad as pressed and no other', () => {
        renderPads({}, 2);

        expect(pad(2)).toHaveAttribute('aria-pressed', 'true');
        expect(pad(1)).toHaveAttribute('aria-pressed', 'false');
    });

    it('lights the chosen drum, not the level, in 16 Levels', () => {
        render(
            <PadGrid
                pads={pads({ 0: { muted: true } })}
                selectedIndex={0}
                onSelectPad={vi.fn()}
                onTriggerPad={vi.fn()}
                sixteenLevelsTarget="velocity"
                targetPadName="P0"
            />
        );

        strike(5);

        expect(lit).toEqual([]);
        expect(light(5).style.opacity).toBe('0');
    });
});
