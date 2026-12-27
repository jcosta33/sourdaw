/** The next representable double above a positive finite `value`: the smallest possible step past a bound. */
export function nextUp(value: number): number {
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, value);
    view.setBigUint64(0, view.getBigUint64(0) + 1n);
    return view.getFloat64(0);
}
