import { logger } from '#/infra/logger/appLogger';
import { resolveToken } from '#/utils/UI/resolveToken';

const FONT_LOAD_TIMEOUT_MS = 1000;

const FIRST_SCREEN_WEIGHTS = [500, 400, 300] as const;

// Weights that other alphabets are set in. The sample holds one character from each
// face in appFonts.css that is not Latin, so every such face is fetched and cached before the browser goes offline.
const WARM_UP_WEIGHTS = [300, 400, 500] as const;
const WARM_UP_SAMPLE = 'Łệ Я Ҙ Ω ἀ';

/** The first family of a font token, quotes included as the token writes it, or undefined when unset. */
const firstFamilyOf = (token: string): string | undefined => {
    const [firstFamily = ''] = resolveToken(token, '').split(',');
    const family = firstFamily.trim();
    return family === '' ? undefined : family;
};

// Upright 500, 400 and 300 at a text size are what the first screen draws; 300 is the weight of text 18px and up.
// Italics and other weights load on demand.
const firstScreenFamilies = (): string[] => {
    const families = [firstFamilyOf('--font-sans'), firstFamilyOf('--font-mono')];
    return Array.from(new Set(families)).filter((family): family is string => family !== undefined);
};

const firstScreenFontLoads = (): string[] =>
    firstScreenFamilies().flatMap((family) => FIRST_SCREEN_WEIGHTS.map((weight) => `${weight} 13px ${family}`));

const settleFontLoad = async (font: string, sample?: string): Promise<void> => {
    try {
        await document.fonts.load(font, sample);
    } catch (error: unknown) {
        logger.error(new Error(`Application font failed to load: ${font}`, { cause: error }));
    }
};

/**
 * Fetches the other-alphabet and musical-sign faces in the background, never awaited. It runs as a
 * macrotask so the first screen's requests are already issued and this one cannot compete with them.
 */
const startFontWarmUp = (): void => {
    setTimeout(() => {
        if (!('fonts' in document)) {
            return;
        }
        const family = firstFamilyOf('--font-sans');
        if (family === undefined) {
            return;
        }
        for (const weight of WARM_UP_WEIGHTS) {
            void settleFontLoad(`${weight} 13px ${family}`, WARM_UP_SAMPLE);
            void settleFontLoad(`italic ${weight} 13px ${family}`, WARM_UP_SAMPLE);
        }
        // The launch screen's tagline is italic.
        void settleFontLoad(`italic 400 13px ${family}`);
    }, 0);
};

/**
 * Resolves once the first-screen fonts settle or after FONT_LOAD_TIMEOUT_MS, whichever comes first.
 * The first render therefore waits for the fonts for at most one second. A failed face falls back
 * to the system font.
 */
export async function loadAppFonts(): Promise<void> {
    if (!('fonts' in document)) {
        return;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, FONT_LOAD_TIMEOUT_MS);
    });
    const loadFirstScreen = async (): Promise<void> => {
        await Promise.all(firstScreenFontLoads().map((font) => settleFontLoad(font)));
        clearTimeout(timer);
    };

    await Promise.race([loadFirstScreen(), timeout]);
    startFontWarmUp();
}
