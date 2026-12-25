import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const loggerError = vi.hoisted(() => vi.fn());

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { error: loggerError },
}));

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { loadAppFonts } from '../loadAppFonts';

const SANS_TOKEN = '--font-sans';
const MONO_TOKEN = '--font-mono';
const SANS_VALUE = "'Made Up Sans Variable', ui-sans-serif, sans-serif";
const MONO_VALUE = "'Made Up Mono Variable', ui-monospace, monospace";
const FIRST_SCREEN_LOADS = [
    "500 13px 'Made Up Sans Variable'",
    "400 13px 'Made Up Sans Variable'",
    "300 13px 'Made Up Sans Variable'",
    "500 13px 'Made Up Mono Variable'",
    "400 13px 'Made Up Mono Variable'",
    "300 13px 'Made Up Mono Variable'",
];

const setToken = (name: string, value: string): void => {
    document.documentElement.style.setProperty(name, value);
};

type FontLoad = (font: string, sample?: string) => Promise<unknown[]>;

const WARM_UP_SAMPLE = 'Łệ Я Ҙ Ω ἀ';
const ITALIC_TAGLINE_LOAD = "italic 400 13px 'Made Up Sans Variable'";
const WARM_UP_LOADS = [
    "300 13px 'Made Up Sans Variable'",
    "italic 300 13px 'Made Up Sans Variable'",
    "400 13px 'Made Up Sans Variable'",
    "italic 400 13px 'Made Up Sans Variable'",
    "500 13px 'Made Up Sans Variable'",
    "italic 500 13px 'Made Up Sans Variable'",
];

const stubFontsLoad = (load: FontLoad): void => {
    Object.defineProperty(document, 'fonts', { value: { load }, configurable: true });
};

const removeFontsStub = (): void => {
    Reflect.deleteProperty(document, 'fonts');
};

describe('loadAppFonts', () => {
    beforeEach(() => {
        // The background warm-up is a timer; fake timers keep one test's warm-up out of the next test's stub.
        vi.useFakeTimers();
        loggerError.mockReset();
        setToken(SANS_TOKEN, SANS_VALUE);
        setToken(MONO_TOKEN, MONO_VALUE);
        resetResolvedTokenCache();
    });

    afterEach(() => {
        removeFontsStub();
        document.documentElement.style.removeProperty(SANS_TOKEN);
        document.documentElement.style.removeProperty(MONO_TOKEN);
        resetResolvedTokenCache();
        vi.useRealTimers();
    });

    it('waits for every first-screen font load before resolving', async () => {
        const resolvers: (() => void)[] = [];
        const load = vi.fn<FontLoad>(
            () =>
                new Promise<unknown[]>((resolve) => {
                    resolvers.push(() => {
                        resolve([]);
                    });
                })
        );
        stubFontsLoad(load);
        let settled = false;

        const loadAndMark = async (): Promise<void> => {
            await loadAppFonts();
            settled = true;
        };
        const pending = loadAndMark();
        await Promise.resolve();

        expect(load.mock.calls.map(([font]) => font)).toEqual(FIRST_SCREEN_LOADS);
        expect(settled).toBe(false);

        for (const resolve of resolvers.slice(0, -1)) {
            resolve();
        }
        await Promise.resolve();
        expect(settled).toBe(false);

        resolvers.at(-1)?.();
        await pending;
        expect(settled).toBe(true);
    });

    it('resolves after the timeout when a font load never settles', async () => {
        vi.useFakeTimers();
        stubFontsLoad(() => new Promise<unknown[]>(() => undefined));
        let settled = false;

        const loadAndMark = async (): Promise<void> => {
            await loadAppFonts();
            settled = true;
        };
        const pending = loadAndMark();
        await vi.advanceTimersByTimeAsync(999);
        expect(settled).toBe(false);

        await vi.advanceTimersByTimeAsync(1);
        await pending;
        expect(settled).toBe(true);
    });

    it('does not reject when a font load rejects, and logs the failure', async () => {
        const failure = new SyntaxError('invalid font');
        stubFontsLoad((font) => (font.includes('Made Up Mono') ? Promise.reject(failure) : Promise.resolve([])));

        await expect(loadAppFonts()).resolves.toBeUndefined();
        const monoLoads = FIRST_SCREEN_LOADS.filter((font) => font.includes('Made Up Mono'));
        expect(loggerError).toHaveBeenCalledTimes(monoLoads.length);
        for (const [logged] of loggerError.mock.calls) {
            expect(logged).toBeInstanceOf(Error);
            expect((logged as Error).cause).toBe(failure);
        }
    });

    it('keeps the other faces and the warm-up when one font load throws synchronously', async () => {
        vi.useFakeTimers();
        const throwingFont = "400 13px 'Made Up Mono Variable'";
        const load = vi.fn<FontLoad>((font) => {
            if (font === throwingFont) {
                throw new TypeError('invalid font');
            }
            return Promise.resolve([]);
        });
        stubFontsLoad(load);

        await expect(loadAppFonts()).resolves.toBeUndefined();
        await vi.advanceTimersByTimeAsync(0);

        const requested = load.mock.calls.map(([font]) => font);
        expect(requested).toEqual(expect.arrayContaining(FIRST_SCREEN_LOADS));
        expect(loggerError).toHaveBeenCalledTimes(1);
        const warmUp = load.mock.calls.filter(([, sample]) => sample !== undefined);
        expect(warmUp.map(([font, sample]) => [font, sample])).toEqual(
            WARM_UP_LOADS.map((font) => [font, WARM_UP_SAMPLE])
        );
    });

    it('requests the sans warm-up faces with the sample text after the first screen', async () => {
        vi.useFakeTimers();
        const load = vi.fn<FontLoad>(() => Promise.resolve([]));
        stubFontsLoad(load);

        await loadAppFonts();
        await vi.advanceTimersByTimeAsync(0);

        const warmUp = load.mock.calls.filter(([, sample]) => sample !== undefined);
        expect(warmUp.map(([font, sample]) => [font, sample])).toEqual(
            WARM_UP_LOADS.map((font) => [font, WARM_UP_SAMPLE])
        );
    });

    it('requests the italic 13px tagline face in the background after the first screen', async () => {
        vi.useFakeTimers();
        const load = vi.fn<FontLoad>(() => Promise.resolve([]));
        stubFontsLoad(load);

        await loadAppFonts();
        const requestedBeforeWarmUp = load.mock.calls.map(([font]) => font);
        await vi.advanceTimersByTimeAsync(0);

        expect(requestedBeforeWarmUp).not.toContain(ITALIC_TAGLINE_LOAD);
        const italic = load.mock.calls.filter(([font, sample]) => font === ITALIC_TAGLINE_LOAD && sample === undefined);
        expect(italic).toEqual([[ITALIC_TAGLINE_LOAD, undefined]]);
    });

    it('does not delay loadAppFonts while a warm-up load never settles', async () => {
        vi.useFakeTimers();
        const load = vi.fn<FontLoad>((_font, sample) =>
            sample === undefined ? Promise.resolve([]) : new Promise<unknown[]>(() => undefined)
        );
        stubFontsLoad(load);
        let settled = false;

        const loadAndMark = async (): Promise<void> => {
            await loadAppFonts();
            settled = true;
        };
        const pending = loadAndMark();
        await vi.advanceTimersByTimeAsync(0);
        expect(load.mock.calls.filter(([, sample]) => sample !== undefined)).toHaveLength(WARM_UP_LOADS.length);
        await pending;

        expect(settled).toBe(true);
    });

    it('resolves at once where document.fonts does not exist', async () => {
        await expect(loadAppFonts()).resolves.toBeUndefined();
    });

    it('skips the load for a font token that is unset', async () => {
        document.documentElement.style.removeProperty(MONO_TOKEN);
        const load = vi.fn<FontLoad>(() => Promise.resolve([]));
        stubFontsLoad(load);

        await loadAppFonts();

        expect(load.mock.calls.map(([font]) => font)).toEqual(FIRST_SCREEN_LOADS.slice(0, 3));
    });

    it('loads the mono family once when it names the same family as sans', async () => {
        setToken(MONO_TOKEN, SANS_VALUE);
        const load = vi.fn<FontLoad>(() => Promise.resolve([]));
        stubFontsLoad(load);

        await loadAppFonts();

        expect(load.mock.calls.map(([font]) => font)).toEqual(FIRST_SCREEN_LOADS.slice(0, 3));
    });
});
