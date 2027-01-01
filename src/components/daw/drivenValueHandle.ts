/**
 * How a control is told where something else is holding its parameter, without its own value moving.
 * `null` draws nothing. A call redraws only that sign, so it can follow playback without a render.
 */
export type DrivenValueHandle = {
    show: (value: number | null) => void;
};
