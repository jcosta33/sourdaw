/**
 * The short-term loudness bar keeps its legibility in Light, and the readings
 * survive the switch.
 *
 * The bar is drawn at the theme's `--screen-dim-alpha`: 0.75 in Dark, 0.85 in Light,
 * where a lower alpha would leave the bar below 3:1 on the light well. A theme switch must
 * change that alpha without restarting the meter, so the measured readings and the
 * frame loop carry on.
 */
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readThemeToken, type Theme } from '#/styles/testing/themeTokens';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { LUFSMeter } from '../LUFSMeter';

const mocks = vi.hoisted(() => ({
    readings: { momentary: -20, shortTerm: -20, integrated: -20 },
    resizeObserverCount: 0,
    dimAlphaLookups: 0,
}));

/** Counts reads of the dim alpha token; every read is passed through to the real resolver. */
vi.mock('#/utils/UI/resolveToken', async () => {
    const actual = await vi.importActual<typeof import('#/utils/UI/resolveToken')>('#/utils/UI/resolveToken');
    return {
        ...actual,
        resolveToken: (property: string, fallback: string): string => {
            if (property === '--screen-dim-alpha') {
                mocks.dimAlphaLookups++;
            }
            return actual.resolveToken(property, fallback);
        },
    };
});

vi.mock('#/modules/AudioEngine/useCases', () => {
    const analyser = { fftSize: 128, getFloatTimeDomainData: (buffer: Float32Array) => buffer.fill(0) };
    return {
        getMasterStereoAnalysers: () => ({ left: analyser, right: analyser }),
        getAudioSampleRate: () => 48_000,
        MomentaryLUFS: class {
            push() {}
            get filled(): boolean {
                return true;
            }
            get energy(): number {
                return 0;
            }
            get value(): number {
                return mocks.readings.momentary;
            }
        },
        ShortTermLUFS: class {
            push() {}
            get value(): number {
                return mocks.readings.shortTerm;
            }
        },
        IntegratedLUFS: class {
            push() {}
            get value(): number {
                return mocks.readings.integrated;
            }
        },
    };
});

const SCREEN_TOKENS = [
    '--color-screen',
    '--color-screen-grid',
    '--color-screen-label',
    '--color-screen-trace',
    '--color-screen-meter-safe',
    '--color-screen-meter-hot',
    '--color-screen-meter-clip',
    '--screen-dim-alpha',
];

/** The short-term bar sits at x = 14 with a 10 px width (SHORT_TERM_BAR_X_PX, BAR_WIDTH_PX). */
const SHORT_TERM_BAR_X = 14;
const BAR_WIDTH = 10;

type FillRect = { fillStyle: string; alpha: number; x: number; w: number };

let fills: FillRect[];
let fillStyle: string;
let globalAlpha: number;
let pendingFrames: Map<number, FrameRequestCallback>;
let nextFrameId: number;

const createRecordingContext = () => ({
    get fillStyle(): string {
        return fillStyle;
    },
    set fillStyle(value: string) {
        fillStyle = value;
    },
    get globalAlpha(): number {
        return globalAlpha;
    },
    set globalAlpha(value: number) {
        globalAlpha = value;
    },
    lineWidth: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    strokeStyle: '',
    fillRect: (x: number, _y: number, w: number) => {
        fills.push({ fillStyle, alpha: globalAlpha, x, w });
    },
    clearRect: () => {},
    setTransform: () => {},
    setLineDash: () => {},
    beginPath: () => {},
    moveTo: () => {},
    lineTo: () => {},
    stroke: () => {},
    fillText: () => {},
});

/** Sets the screen tokens and the theme class the way the theme switch does. */
const applyTheme = (theme: Theme): void => {
    const root = document.documentElement;
    root.classList.remove('dark', 'light');
    root.classList.add(theme);
    for (const name of SCREEN_TOKENS) {
        root.style.setProperty(name, readThemeToken(theme, name));
    }
};

/** The short-term bar's fills: the bar's own colour, not the unlit column, the bed gaps or the label colour. */
const shortTermBarFills = (): FillRect[] =>
    fills.filter(
        (fill) =>
            fill.x === SHORT_TERM_BAR_X &&
            fill.w === BAR_WIDTH &&
            fill.fillStyle !== readThemeToken('dark', '--color-screen-grid') &&
            fill.fillStyle !== readThemeToken('dark', '--color-screen') &&
            fill.fillStyle !== readThemeToken('light', '--color-screen-grid') &&
            fill.fillStyle !== readThemeToken('light', '--color-screen')
    );

/** Runs the newest frame the meter has scheduled. */
const runPendingFrame = (): void => {
    const [id, frame] = [...pendingFrames.entries()].at(-1)!;
    pendingFrames.delete(id);
    frame(0);
};

describe('LUFSMeter theme', () => {
    beforeEach(() => {
        fills = [];
        fillStyle = '';
        globalAlpha = 1;
        pendingFrames = new Map();
        nextFrameId = 1;
        mocks.readings = { momentary: -20, shortTerm: -20, integrated: -20 };
        mocks.resizeObserverCount = 0;
        HTMLCanvasElement.prototype.getContext = (() =>
            createRecordingContext()) as unknown as typeof HTMLCanvasElement.prototype.getContext;
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
            const id = nextFrameId++;
            pendingFrames.set(id, callback);
            return id;
        });
        vi.stubGlobal('cancelAnimationFrame', (id: number) => {
            pendingFrames.delete(id);
        });
        vi.spyOn(performance, 'now').mockReturnValue(10_000);
        vi.stubGlobal(
            'ResizeObserver',
            class {
                constructor() {
                    mocks.resizeObserverCount++;
                }
                observe() {}
                unobserve() {}
                disconnect() {}
            }
        );
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        document.documentElement.className = '';
        document.documentElement.removeAttribute('style');
        resetResolvedTokenCache();
    });

    it("draws the short-term bar at each theme's dim alpha through a live switch from Dark to Light, with the readings kept", async () => {
        applyTheme('dark');
        resetResolvedTokenCache();
        const { container, unmount } = render(<LUFSMeter />);
        const canvas = container.querySelector('canvas')!;

        expect(shortTermBarFills().at(-1)?.alpha).toBe(Number(readThemeToken('dark', '--screen-dim-alpha')));
        const readoutBeforeSwitch = canvas.getAttribute('aria-label');
        expect(readoutBeforeSwitch).toContain('Integrated -20.0');
        const resizeObserversBeforeSwitch = mocks.resizeObserverCount;

        act(() => {
            applyTheme('light');
        });

        // The bar's alpha is read on theme change; the next frame draws with it.
        await waitFor(() => {
            runPendingFrame();
            expect(shortTermBarFills().at(-1)?.alpha).toBe(Number(readThemeToken('light', '--screen-dim-alpha')));
        });

        // The readings are still the ones measured before the switch.
        expect(canvas.getAttribute('aria-label')).toBe(readoutBeforeSwitch);
        expect(screen.getByText('-20.0 LUFS')).toBeInTheDocument();
        // The main effect did not rerun: it would create a new ResizeObserver.
        expect(mocks.resizeObserverCount).toBe(resizeObserversBeforeSwitch);

        // Once the switch has landed, further frames must not read the token again.
        await act(async () => {
            await new Promise((resolve) => {
                setTimeout(resolve, 0);
            });
        });
        expect(mocks.dimAlphaLookups).toBeGreaterThan(0);
        const lookupsAfterSwitch = mocks.dimAlphaLookups;
        for (let frame = 0; frame < 5; frame++) {
            runPendingFrame();
        }
        expect(mocks.dimAlphaLookups).toBe(lookupsAfterSwitch);
        unmount();
    });
});
