import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const loggerError = vi.hoisted(() => vi.fn());

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { error: loggerError },
}));

import { loadAppFonts } from '../loadAppFonts';

const FIRST_SCREEN_LOADS = ['400 13px "Inter Variable"', '400 13px "JetBrains Mono Variable"'];

type FontLoad = (font: string) => Promise<unknown[]>;

const stubFontsLoad = (load: FontLoad): void => {
    Object.defineProperty(document, 'fonts', { value: { load }, configurable: true });
};

const removeFontsStub = (): void => {
    Reflect.deleteProperty(document, 'fonts');
};

describe('loadAppFonts', () => {
    beforeEach(() => {
        loggerError.mockReset();
    });

    afterEach(() => {
        removeFontsStub();
        vi.useRealTimers();
    });

    it('waits for both first-screen font loads before resolving', async () => {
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

        const pending = loadAppFonts().then(() => {
            settled = true;
        });
        await Promise.resolve();

        expect(load.mock.calls.map(([font]) => font)).toEqual(FIRST_SCREEN_LOADS);
        expect(settled).toBe(false);

        resolvers[0]?.();
        await Promise.resolve();
        expect(settled).toBe(false);

        resolvers[1]?.();
        await pending;
        expect(settled).toBe(true);
    });

    it('resolves after the timeout when a font load never settles', async () => {
        vi.useFakeTimers();
        stubFontsLoad(() => new Promise<unknown[]>(() => undefined));
        let settled = false;

        const pending = loadAppFonts().then(() => {
            settled = true;
        });
        await vi.advanceTimersByTimeAsync(999);
        expect(settled).toBe(false);

        await vi.advanceTimersByTimeAsync(1);
        await pending;
        expect(settled).toBe(true);
    });

    it('does not reject when a font load rejects, and logs the failure', async () => {
        const failure = new SyntaxError('invalid font');
        stubFontsLoad((font) => (font.includes('Mono') ? Promise.reject(failure) : Promise.resolve([])));

        await expect(loadAppFonts()).resolves.toBeUndefined();
        expect(loggerError).toHaveBeenCalledOnce();
        const [logged] = loggerError.mock.calls[0] ?? [];
        expect(logged).toBeInstanceOf(Error);
        expect((logged as Error).cause).toBe(failure);
    });

    it('resolves at once where document.fonts does not exist', async () => {
        await expect(loadAppFonts()).resolves.toBeUndefined();
    });
});
