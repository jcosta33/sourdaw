import { mix, readThemeToken, type Theme } from '#/styles/testing/themeTokens';

/** An `rgba` tint token over an opaque ground. */
export function tintOver(theme: Theme, token: string, ground: string): string {
    const [red = 0, green = 0, blue = 0, alpha = 1] = (readThemeToken(theme, token).match(/[\d.]+/gu) ?? []).map(
        Number
    );
    const hex = [red, green, blue].map((channel) => channel.toString(16).padStart(2, '0')).join('');
    return mix(`#${hex}`, ground, alpha);
}
