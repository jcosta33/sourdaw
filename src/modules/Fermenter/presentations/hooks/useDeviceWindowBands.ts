/**
 * Which width band the panel's window is in, for the two parts that change place rather than only size.
 * CSS cannot move a part to another place in the page, so the width is measured.
 */
import { useLayoutEffect, useState } from 'react';

// The measured row spans the window inside its two 1px borders, so each limit is the window's width less 2px.
const READOUTS_IN_BODY_BELOW_ROW_PX = 640 - 2;
const COMPACT_STATUS_BELOW_ROW_PX = 900 - 2;

type DeviceWindowBands = {
    /** Goes on the tab row, which is as wide as the window. */
    rowRef: (element: HTMLElement | null) => void;
    /** Too narrow for the voice count and meters to stay in the tab row. */
    readoutsInBody: boolean;
    /** Too narrow for the title row to spell out the patch's state. */
    compactStatus: boolean;
};

export function useDeviceWindowBands(): DeviceWindowBands {
    // State rather than a ref: the window's row mounts what is drawn into it after the panel's first commit.
    const [row, setRow] = useState<HTMLElement | null>(null);
    const [rowWidth, setRowWidth] = useState(0);

    useLayoutEffect(() => {
        if (!row) {
            return undefined;
        }
        const measure = (): void => setRowWidth(row.clientWidth);
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(row);
        return () => observer.disconnect();
    }, [row]);

    // No width means nothing is laid out yet, so the window counts as wide.
    const narrowerThan = (limit: number): boolean => rowWidth > 0 && rowWidth < limit;

    return {
        rowRef: setRow,
        readoutsInBody: narrowerThan(READOUTS_IN_BODY_BELOW_ROW_PX),
        compactStatus: narrowerThan(COMPACT_STATUS_BELOW_ROW_PX),
    };
}
