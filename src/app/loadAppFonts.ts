import { logger } from '#/infra/logger/appLogger';

const FONT_LOAD_TIMEOUT_MS = 1000;

// Upright weight 400 at a text size is what the first screen draws; italics and other weights load on demand.
const FIRST_SCREEN_FONT_LOADS: readonly string[] = ['400 13px "Inter Variable"', '400 13px "JetBrains Mono Variable"'];

const settleFontLoad = (font: string): Promise<void> =>
    document.fonts.load(font).then(
        () => undefined,
        (error: unknown) => {
            logger.error(new Error(`Application font failed to load: ${font}`, { cause: error }));
        }
    );

/**
 * Resolves once the first-screen fonts settle or after a bounded wait, so a slow or
 * failed font never blocks the first paint. A failed face falls back to the system font.
 */
export async function loadAppFonts(): Promise<void> {
    if (!('fonts' in document)) {
        return;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, FONT_LOAD_TIMEOUT_MS);
    });
    const loads = Promise.all(FIRST_SCREEN_FONT_LOADS.map(settleFontLoad)).then(() => {
        clearTimeout(timer);
    });

    await Promise.race([loads, timeout]);
}
