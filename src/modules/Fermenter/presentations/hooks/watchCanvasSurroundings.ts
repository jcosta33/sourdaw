/**
 * What a panel's canvas has to follow besides the values it shows: its size, the theme, forced colours and the
 * screen's pixel ratio.
 */
export const FORCED_COLORS_QUERY = '(forced-colors: active)';

/** Calls back whenever the canvas needs drawing again for one of those reasons. */
export function watchCanvasSurroundings(canvas: HTMLCanvasElement, redraw: () => void): () => void {
    const size = new ResizeObserver(redraw);
    size.observe(canvas);
    const theme = new MutationObserver(redraw);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] });
    const forcedColors = window.matchMedia(FORCED_COLORS_QUERY);
    forcedColors.addEventListener('change', redraw);

    // A query names one pixel ratio, so each change is watched for from the new ratio.
    let density = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    function onDensityChange(): void {
        density.removeEventListener('change', onDensityChange);
        density = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
        density.addEventListener('change', onDensityChange);
        redraw();
    }
    density.addEventListener('change', onDensityChange);

    return () => {
        size.disconnect();
        theme.disconnect();
        forcedColors.removeEventListener('change', redraw);
        density.removeEventListener('change', onDensityChange);
    };
}
