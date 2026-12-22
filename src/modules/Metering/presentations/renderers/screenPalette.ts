/**
 * Colours and label font for the dark instrument screens (spectrum analyzer and
 * other canvas meters). The screen tokens are the same in both themes. The level
 * meter gradient and spectrogram LUT are built when their effect runs, not per frame,
 * so colours set from these tokens only refresh on remount.
 */
import { resolveToken } from '#/utils/UI/resolveToken';

export const SCREEN_LABEL_FONT = "11px 'JetBrains Mono', ui-monospace, Menlo, monospace";

export const screenColor = {
    bed: (): string => resolveToken('--color-screen', '#040303'),
    grid: (): string => resolveToken('--color-screen-grid', 'rgba(255, 238, 214, 0.07)'),
    gridStrong: (): string => resolveToken('--color-screen-grid-strong', 'rgba(255, 238, 214, 0.14)'),
    label: (): string => resolveToken('--color-screen-label', '#a39e98'),
    trace: (): string => resolveToken('--color-screen-trace', '#7fa6c9'),
    traceWave: (): string => resolveToken('--color-screen-trace-wave', '#7fbf93'),
    traceStereo: (): string => resolveToken('--color-screen-trace-stereo', '#b0a2cc'),
    meterSafe: (): string => resolveToken('--color-screen-meter-safe', '#5f9c74'),
    meterHot: (): string => resolveToken('--color-screen-meter-hot', '#cda75a'),
    meterClip: (): string => resolveToken('--color-screen-meter-clip', '#c4574a'),
    lit: (): string => resolveToken('--color-screen-lit', '#f4c480'),
};
