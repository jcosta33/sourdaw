import { type ReactElement } from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { stylesheetRules } from '#/styles/testing/mainStylesheetRules';

import { type SixteenLevelsTarget } from '../../../models/SixteenLevelsTarget';
import { createDefaultKit, type PadState } from '../../../models/ToasterKit';
import { PadGrid } from '../PadGrid';

type Light = {
    pad: string | null;
    keyframes: Keyframe[];
    options: KeyframeAnimationOptions;
    cancel: () => void;
};

const lit: Light[] = [];

type Changes = Record<number, Partial<PadState>>;

function pads(changes: Changes = {}): PadState[] {
    return createDefaultKit().pads.map((pad, index) => ({ ...pad, name: `P${index}`, ...changes[index] }));
}

function grid(changes: Changes = {}, chosen = 0, sixteenLevelsTarget?: SixteenLevelsTarget): ReactElement {
    return (
        <PadGrid
            pads={pads(changes)}
            selectedIndex={chosen}
            onSelectPad={vi.fn()}
            onTriggerPad={vi.fn()}
            sixteenLevelsTarget={sixteenLevelsTarget}
            targetPadName={`P${chosen}`}
        />
    );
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
        value: function animate(this: HTMLElement, keyframes: Keyframe[], options: KeyframeAnimationOptions) {
            const cancel = vi.fn();
            lit.push({ pad: this.getAttribute('data-pad-light'), keyframes, options, cancel });
            return { cancel };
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
        render(grid());
        expect(pad(1)).not.toHaveAttribute('data-struck');

        strike(1);
        expect(pad(1)).toHaveAttribute('data-struck', 'true');
        expect(pad(0)).not.toHaveAttribute('data-struck');

        act(() => {
            vi.advanceTimersByTime(120);
        });
        expect(pad(1)).not.toHaveAttribute('data-struck');
    });

    it("lights its element from full strength back to rest, without changing the pad's class or style", () => {
        render(grid());
        const resting = { className: pad(1).className, style: pad(1).getAttribute('style') };

        strike(1);

        expect(lit).toHaveLength(1);
        // One keyframe, so the fade runs to the element's own opacity, which is the resting one.
        expect(lit[0]?.keyframes).toEqual([{ opacity: 1, offset: 0 }]);
        expect(lit[0]?.options.duration).toBeCloseTo((76 * 1000) / 60);
        expect(lit[0]?.options.easing).toMatch(/^linear\(0\.000, .*, 1\)$/u);
        expect(lit[0]?.options.fill).toBeUndefined();
        expect(light(1).style.opacity).toBe('0.08');
        expect(pad(1).className).toBe(resting.className);
        expect(pad(1).getAttribute('style')).toBe(resting.style);
    });

    it('holds its light for 120ms without a fade when reduced motion is asked for', () => {
        render(grid());
        const answer = window.matchMedia('(prefers-reduced-motion: reduce)');
        vi.mocked(window.matchMedia).mockReturnValueOnce({ ...answer, matches: true });

        strike(1);

        expect(lit[0]?.keyframes).toEqual([{ opacity: 1 }, { opacity: 1 }]);
        expect(lit[0]?.options).toEqual({ duration: 120 });
    });

    it('starts no light on a muted pad, takes its element to no opacity and says Mute', () => {
        render(grid({ 1: { muted: true } }));

        strike(1);

        expect(lit).toEqual([]);
        expect(light(1).style.opacity).toBe('0');
        expect(light(2).style.opacity).toBe('0.08');
        expect(pad(1)).toHaveTextContent('Mute');
    });

    // The pad's label stands in place of what it holds, so the word has to describe it.
    it('describes a muted pad as muted to a screen reader, under its usual name', () => {
        const view = render(grid());
        const name = pad(1).getAttribute('aria-label');

        view.rerender(grid({ 1: { muted: true } }));

        expect(pad(1)).toHaveAccessibleDescription('Mute');
        expect(pad(1)).toHaveAttribute('aria-label', name);
    });

    it('describes no pad as muted while it is not', () => {
        const view = render(grid({ 1: { muted: true } }));
        expect(pad(2)).not.toHaveAttribute('aria-describedby');

        view.rerender(grid());

        expect(pad(1)).not.toHaveAttribute('aria-describedby');
    });

    it('ends a fading light when its pad is muted, and no other', () => {
        const view = render(grid());
        strike(1);
        strike(2);
        expect(lit[0]?.cancel).not.toHaveBeenCalled();

        view.rerender(grid({ 1: { muted: true } }));

        expect(lit[0]?.cancel).toHaveBeenCalled();
        expect(lit[1]?.cancel).not.toHaveBeenCalled();
    });

    it('ends the fade before it when a pad is hit again', () => {
        render(grid());
        strike(1);
        expect(lit[0]?.cancel).not.toHaveBeenCalled();

        strike(1);

        expect(lit).toHaveLength(2);
        expect(lit[0]?.cancel).toHaveBeenCalled();
        expect(lit[1]?.cancel).not.toHaveBeenCalled();
    });

    it.each([
        ['into', undefined, 'velocity'],
        ['out of', 'velocity', undefined],
    ] as const)('ends running fades on the way %s 16 Levels, where each pad stands for another', (_way, from, to) => {
        const view = render(grid({}, 0, from));
        strike(1);
        strike(5);

        view.rerender(grid({}, 0, to));

        expect(lit[0]?.cancel).toHaveBeenCalled();
        expect(lit[1]?.cancel).toHaveBeenCalled();
    });

    it("starts no light on a pad silenced by another pad's solo", () => {
        render(grid({ 2: { soloed: true } }));

        strike(1);
        strike(2);

        expect(lit.map((entry) => entry.pad)).toEqual(['2']);
    });
});

describe("a pad's stylesheet rules", () => {
    it('reach the parts of a chosen, struck pad, which no utility class may override', () => {
        render(grid({}, 0));
        strike(0);
        const shipped = stylesheetRules().map((rule) => rule.selector);
        const elementClip = ".toaster-pad[aria-pressed='true'] > .toaster-pad-element";
        const struckShadow = ".toaster-pad[aria-pressed='true'][data-struck]";
        const contrastFrame = `${struckShadow}::after`;
        const struckContent = '.toaster-pad[data-struck] > [data-pad-content]';
        // Forced colours hold the pad's text still under its border, thin or chosen.
        const contrastContent = [
            '.toaster-pad > [data-pad-content]',
            ".toaster-pad[aria-pressed='true'] > [data-pad-content]",
        ];
        const contentRules = [struckContent, ...contrastContent];
        const content = pad(0).querySelector('[data-pad-content]');

        expect(shipped).toEqual(expect.arrayContaining([elementClip, struckShadow, contrastFrame, ...contentRules]));
        expect(contentRules.filter((selector) => !content?.matches(selector))).toEqual([]);
        expect(light(0).matches(elementClip)).toBe(true);
        expect(pad(0).querySelector('[data-pad-rest]')?.matches(elementClip)).toBe(true);
        // The frame is a pseudo-element of the pad, so the pad itself has to match what comes before `::after`.
        expect(pad(0).matches(struckShadow)).toBe(true);
        // A utility beats a component rule, and an `overflow-*` one would cut off the high-contrast frame.
        expect(Array.from(pad(0).classList).filter((name) => /(?:^|:|!)overflow-/u.test(name))).toEqual([]);
    });
});

describe("a focused pad's ring", () => {
    it('stands 1px off its edge', () => {
        render(grid());

        expect(pad(0)).toHaveClass(
            'focus-visible:outline-1',
            'focus-visible:outline-offset-1',
            'focus-visible:outline-solid',
            'focus-visible:outline-ring'
        );
    });
});

describe("a pad's words", () => {
    it('names the engine in words and keeps the stored name in the title', () => {
        render(grid({ 0: { engineType: 'hihat-fm-closed' } }));

        const engine = pad(0).querySelector('[data-pad-engine]');
        expect(engine).toHaveTextContent(/^Closed$/);
        expect(engine).toHaveAttribute('title', 'hihat-fm-closed');
    });

    // jsdom wraps nothing: the `<wbr>` is the place the browser is offered before it breaks where it must.
    it('offers a line break between the two words of "Woodblock", and changes no text', () => {
        render(grid({ 0: { name: 'Woodblock' }, 1: { name: 'Supercalifragilistic' } }));

        const name = pad(0).querySelector('[data-pad-name]');
        expect(Array.from(name?.childNodes ?? [], (node) => node.textContent || node.nodeName)).toEqual([
            'Wood',
            'WBR',
            'block',
        ]);
        expect(name?.textContent).toBe('Woodblock');
        expect(pad(0).getAttribute('title')).toContain('Woodblock');

        // A name typed by a musician has no such place, and still breaks where it runs out of room.
        const typed = pad(1).querySelector('[data-pad-name]');
        expect(typed?.querySelector('wbr')).toBeNull();
        expect(typed).toHaveClass('wrap-anywhere');
    });

    it('reports the chosen pad as pressed in its ARIA state, and no other', () => {
        render(grid({}, 2));

        expect(pad(2)).toHaveAttribute('aria-pressed', 'true');
        expect(pad(1)).toHaveAttribute('aria-pressed', 'false');
    });
});

describe('a level struck in 16 Levels', () => {
    it('lights its own element while the chosen drum is audible', () => {
        render(grid({}, 0, 'velocity'));

        strike(5);

        expect(lit.map((entry) => entry.pad)).toEqual(['5']);
        expect(light(5).style.opacity).toBe('0.08');
    });

    it('starts no light while the chosen drum is muted', () => {
        render(grid({ 0: { muted: true } }, 0, 'velocity'));

        strike(5);

        expect(lit).toEqual([]);
        expect(light(5).style.opacity).toBe('0');
    });

    it('ends its fading light when the chosen drum is muted', () => {
        const view = render(grid({}, 0, 'velocity'));
        strike(5);

        view.rerender(grid({ 0: { muted: true } }, 0, 'velocity'));

        expect(lit[0]?.cancel).toHaveBeenCalled();
    });
});
