/**
 * The choice the engine makes from a stored selector value: it receives single precision and converts with
 * Rust's `as u8` (towards zero, negatives and NaN to 0) before capping at `last` (`set_param` in `layer.rs`).
 */
export function engineSelector(stored: number, last: number): number {
    const received = Math.fround(stored);
    if (Number.isNaN(received)) {
        return 0;
    }
    return Math.max(0, Math.min(last, Math.trunc(received)));
}
