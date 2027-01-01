/**
 * How a control is told where automation is currently holding its parameter (`null` when not driven).
 * `show(value)` moves the cap or pointer to that live value via transform and shows the set value as
 * a faint mark, without triggering a React re-render.
 */
export type DrivenValueHandle = {
    show: (value: number | null) => void;
};
