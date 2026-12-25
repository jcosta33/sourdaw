import { logger } from '#/infra/logger/appLogger';
import { resolveToken } from '#/utils/UI/resolveToken';

const FONT_LOAD_TIMEOUT_MS = 1000;

const FIRST_SCREEN_WEIGHTS = [500, 400] as const;

/** The first family of a font token, quotes included as the token writes it, or undefined when unset. */
const firstFamilyOf = (token: string): string | undefined => {
    const [firstFamily = ''] = resolveToken(token, '').split(',');
    const family = firstFamily.trim();
    return family === '' ? undefined : family;
};

// Upright 500 and 400 at a text size are what the first screen draws; italics and other weights load on demand.
const firstScreenFamilies = (): string[] => {
    const families = [firstFamilyOf('--font-sans'), firstFamilyOf('--font-mono')];
    return [...new Set(families)].filter((family): family is string => family !== undefined);
};

const firstScreenFontLoads = (): string[] =>
    firstScreenFamilies().flatMap((family) => FIRST_SCREEN_WEIGHTS.map((weight) => `${weight} 13px ${family}`));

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
    const loads = Promise.all(firstScreenFontLoads().map(settleFontLoad)).then(() => {
        clearTimeout(timer);
    });

    await Promise.race([loads, timeout]);
}
