/**
 * Colours and label font for the instrument screens (spectrum analyzer and other
 * canvas meters). Each theme has its own screen values: a dark bed in Dark, a light
 * well in Light. Drawings that cache colours (the level meter gradient, the
 * spectrogram LUT) are rebuilt when `useThemeRevision` changes, so they repaint on a
 * theme switch.
 */
import { canvasFont } from '#/utils/UI/canvasFont';
import { resolveToken } from '#/utils/UI/resolveToken';

/** Font size, in CSS pixels, of every screen label. Its line height is used for label layout. */
export const SCREEN_LABEL_SIZE_PX = 11;

/**
 * The canvas font for screen labels. It reads the font tokens, so call it once per effect run and keep
 * the string; it is not for a per-frame draw function.
 */
export const screenLabelFont = (): string => canvasFont({ family: 'mono', sizePx: SCREEN_LABEL_SIZE_PX });

/** The one margin, in CSS pixels, between a screen edge and text drawn inside it. */
export const SCREEN_INSET_PX = 3;

/** Opacity of phase-correlation segments over the bed. Each theme's inks must hold 3:1 at this alpha. */
export const SCREEN_SEGMENT_ALPHA = 0.75;

/** Opacity of goniometer points over the bed. The stereo ink must hold 3:1 at this alpha. */
export const SCREEN_POINT_ALPHA = 0.7;

export const screenColor = {
    bed: (): string => resolveToken('--color-screen', '#040303'),
    grid: (): string => resolveToken('--color-screen-grid', 'rgba(255, 255, 255, 0.06)'),
    gridStrong: (): string => resolveToken('--color-screen-grid-strong', 'rgba(255, 255, 255, 0.12)'),
    label: (): string => resolveToken('--color-screen-label', '#a39e98'),
    trace: (): string => resolveToken('--color-screen-trace', '#7fa6c9'),
    traceWave: (): string => resolveToken('--color-screen-trace-wave', '#7fbf93'),
    traceStereo: (): string => resolveToken('--color-screen-trace-stereo', '#b0a2cc'),
    meterSafe: (): string => resolveToken('--color-screen-meter-safe', '#5f9c74'),
    meterHot: (): string => resolveToken('--color-screen-meter-hot', '#cda75a'),
    meterClip: (): string => resolveToken('--color-screen-meter-clip', '#c4574a'),
    heat: (): string => resolveToken('--color-screen-heat', '#cda75a'),
    lit: (): string => resolveToken('--color-screen-lit', '#f4c480'),
};
