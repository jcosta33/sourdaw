/**
 * Which size band the panel's window is in, for the parts that change place rather than only size.
 * CSS cannot move a part to another place in the page, so the window is measured.
 */
import { useLayoutEffect, useState } from 'react';

const READOUTS_IN_BODY_BELOW_WIDTH_PX = 640;
const COMPACT_STATUS_BELOW_WIDTH_PX = 900;
// Below this the fixed rows leave too little for even one control.
const TABS_IN_BODY_BELOW_HEIGHT_PX = 240;

type Bands = {
    /** Too narrow for the voice count and meters to stay in the tab row. */
    readoutsInBody: boolean;
    /** Too narrow for the title row to spell out the patch's state. */
    compactStatus: boolean;
    /** Too low for the tab row to stay fixed above the scrolling content. */
    tabsInBody: boolean;
};

// Without a window, or before it is laid out, everything counts as wide and high.
const UNMEASURED: Bands = { readoutsInBody: false, compactStatus: false, tabsInBody: false };

function bandsOf(width: number, height: number): Bands {
    return {
        readoutsInBody: width > 0 && width < READOUTS_IN_BODY_BELOW_WIDTH_PX,
        compactStatus: width > 0 && width < COMPACT_STATUS_BELOW_WIDTH_PX,
        tabsInBody: height > 0 && height < TABS_IN_BODY_BELOW_HEIGHT_PX,
    };
}

function sameBands(first: Bands, second: Bands): boolean {
    return (
        first.readoutsInBody === second.readoutsInBody &&
        first.compactStatus === second.compactStatus &&
        first.tabsInBody === second.tabsInBody
    );
}

type DeviceWindowBands = Bands & {
    /** Goes on the panel's root, which is what finds the window round it. */
    panelRef: (element: HTMLElement | null) => void;
};

export function useDeviceWindowBands(): DeviceWindowBands {
    const [panel, setPanel] = useState<HTMLElement | null>(null);
    const [bands, setBands] = useState(UNMEASURED);

    useLayoutEffect(() => {
        const deviceWindow = panel?.closest<HTMLElement>('[role="dialog"]');
        if (!deviceWindow) {
            return undefined;
        }
        const measure = (): void => {
            const next = bandsOf(deviceWindow.offsetWidth, deviceWindow.offsetHeight);
            setBands((current) => (sameBands(current, next) ? current : next));
        };
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(deviceWindow);
        return () => observer.disconnect();
    }, [panel]);

    return { panelRef: setPanel, ...bands };
}
