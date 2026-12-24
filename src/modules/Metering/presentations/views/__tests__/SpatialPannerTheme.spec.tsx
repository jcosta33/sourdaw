/**
 * The spatial panner repaints in the new theme without moving the source.
 *
 * The source position and distance are component state, set by the user. A theme
 * switch must repaint the canvas with the new colours and keep the source where the
 * user left it.
 */
import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readThemeToken, type Theme } from '#/styles/testing/themeTokens';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { SpatialPanner } from '../SpatialPanner';

const SIZE = 120;
const SCREEN_TOKENS = [
    '--color-screen',
    '--color-screen-grid',
    '--color-screen-grid-strong',
    '--color-screen-label',
    '--color-screen-trace',
];

type Arc = { x: number; y: number; radius: number };
type Painted = { bedFills: string[]; sourceDots: Arc[] };

let painted: Painted;
let fillStyle: string;

/** A recording 2D context: fills are attributed to the fillStyle in force when they were drawn. */
const createRecordingContext = () => {
    let pendingArc: Arc | null = null;
    return {
        globalAlpha: 1,
        strokeStyle: '',
        lineWidth: 1,
        font: '',
        textAlign: 'left',
        textBaseline: 'alphabetic',
        get fillStyle(): string {
            return fillStyle;
        },
        set fillStyle(value: string) {
            fillStyle = value;
        },
        fillRect: (_x: number, _y: number, width: number, height: number) => {
            if (width === SIZE && height === SIZE) {
                painted.bedFills.push(fillStyle);
            }
        },
        beginPath: () => {
            pendingArc = null;
        },
        arc: (x: number, y: number, radius: number) => {
            pendingArc = { x, y, radius };
        },
        fill: () => {
            if (pendingArc?.radius === 5) {
                painted.sourceDots.push(pendingArc);
            }
        },
        moveTo: () => {},
        lineTo: () => {},
        stroke: () => {},
        fillText: () => {},
        setTransform: () => {},
    };
};

/** Sets the screen tokens and the theme class the way the theme switch does. */
const applyTheme = (theme: Theme): void => {
    const root = document.documentElement;
    root.classList.remove('dark', 'light');
    root.classList.add(theme);
    for (const name of SCREEN_TOKENS) {
        root.style.setProperty(name, readThemeToken(theme, name));
    }
};

describe('SpatialPanner theme', () => {
    beforeEach(() => {
        painted = { bedFills: [], sourceDots: [] };
        fillStyle = '';
        const context = createRecordingContext();
        HTMLCanvasElement.prototype.getContext = (() =>
            context) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    });

    afterEach(() => {
        document.documentElement.className = '';
        document.documentElement.removeAttribute('style');
        resetResolvedTokenCache();
    });

    it('repaints the bed in the light colour and keeps the source where the user moved it', async () => {
        applyTheme('dark');
        resetResolvedTokenCache();
        const { container, unmount } = render(<SpatialPanner size={SIZE} azimuth={0} distance={0.5} />);
        const canvas = container.querySelector('canvas')!;

        // Move the source with the keyboard: one step clockwise, 0° to 15°.
        fireEvent.keyDown(canvas, { key: 'ArrowRight' });
        expect(canvas.getAttribute('aria-valuenow')).toBe('15');
        const movedSource = painted.sourceDots.at(-1)!;

        const lightBed = readThemeToken('light', '--color-screen');
        painted.bedFills = [];
        act(() => {
            applyTheme('light');
        });

        await waitFor(() => {
            expect(painted.bedFills).toContain(lightBed);
        });
        expect(painted.bedFills.at(-1)).toBe(lightBed);

        const sourceAfterSwitch = painted.sourceDots.at(-1)!;
        expect(sourceAfterSwitch.x).toBeCloseTo(movedSource.x, 9);
        expect(sourceAfterSwitch.y).toBeCloseTo(movedSource.y, 9);
        const requeried = container.querySelector('canvas');
        expect(requeried).toBe(canvas);
        expect(requeried!.getAttribute('aria-valuenow')).toBe('15');
        unmount();
    });
});
