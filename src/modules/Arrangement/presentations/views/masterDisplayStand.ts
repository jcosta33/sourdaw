/** What stands on the master display's canvas: a spectrum, or the display at rest. */

export type MasterDisplayStand = {
    /** Draws the display at rest. */
    rest: () => void;
    /** Rests, unless it already does. */
    settle: () => void;
    /** For a change of what is drawn: at once while at rest, else with the next frame. */
    redraw: () => void;
    drew: (frameTime: DOMHighResTimeStamp) => void;
    markStale: () => void;
    /** Whether the next frame must draw however soon it is. */
    isStale: () => boolean;
    drawnAt: () => number;
    /** For a canvas cleared from outside: nothing of the old drawing is left to rest. */
    forget: () => void;
};

export function createMasterDisplayStand(drawRest: () => void): MasterDisplayStand {
    let isDrawingSpectrum = false;
    let isStale = false;
    let drawnAt = Number.NEGATIVE_INFINITY;

    const rest = (): void => {
        drawRest();
        isDrawingSpectrum = false;
        isStale = false;
    };

    return {
        rest,
        settle: () => {
            if (isDrawingSpectrum || isStale) {
                rest();
            }
        },
        redraw: () => {
            isStale = true;
            if (!isDrawingSpectrum) {
                rest();
            }
        },
        drew: (frameTime) => {
            drawnAt = frameTime;
            isDrawingSpectrum = true;
            isStale = false;
        },
        markStale: () => {
            isStale = true;
        },
        isStale: () => isStale,
        drawnAt: () => drawnAt,
        forget: () => {
            isDrawingSpectrum = false;
            isStale = false;
        },
    };
}
