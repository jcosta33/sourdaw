/**
 * The picture a two-axis pad draws on its screen: the grid, the crosshair and the dot.
 */
import { type ReactElement, type ReactNode } from 'react';

/**
 * The pad's screen. Each pad adds its own height. Its group name is what the crosshair watches for a slider
 * that has the keyboard's focus.
 */
export const PAD_SCREEN_CLASS_NAME = 'group/pad daw-screen relative w-full select-none overflow-clip rounded-[3px]';

const PAD_PUCK_CLASS_NAME =
    'absolute -mt-[7px] -ml-[7px] size-3.5 rounded-full bg-accent-lavender forced-colors:bg-[CanvasText]';
const PAD_HOLLOW_PUCK_CLASS_NAME =
    'absolute -mt-[7px] -ml-[7px] size-3.5 rounded-full border-2 border-accent-lavender forced-colors:border-[CanvasText]';

const GRID_LINES = ['25%', '50%', '75%'];

type PadArtworkProps = {
    /** Across the pad, 0 at the left edge. */
    x: number;
    /** Up the pad, 0 at the bottom edge. */
    y: number;
    /** Draws the dot as a ring, for a place that does not yet say what is heard. */
    hollow?: boolean;
    /** The pad's labels, drawn under the dot, so that it can be found wherever it stands. */
    children: ReactNode;
};

export const PadArtwork = ({ x, y, hollow = false, children }: PadArtworkProps): ReactElement => {
    const puckLeft = `${x * 100}%`;
    const puckTop = `${(1 - y) * 100}%`;

    return (
        // Clipped, so that nothing drawn covers the line round the display.
        <div aria-hidden="true" className="absolute inset-0 [clip-path:inset(1px)]">
            {GRID_LINES.map((offset) => (
                <div
                    key={`column-${offset}`}
                    data-pad-grid="column"
                    className="absolute inset-y-0 -ml-px w-px bg-screen-grid forced-colors:bg-[GrayText]"
                    style={{ left: offset }}
                />
            ))}
            {GRID_LINES.map((offset) => (
                <div
                    key={`row-${offset}`}
                    data-pad-grid="row"
                    className="absolute inset-x-0 -mt-px h-px bg-screen-grid forced-colors:bg-[GrayText]"
                    style={{ top: offset }}
                />
            ))}
            {/* A line comes up to full strength while the slider that moves it has the keyboard's focus. */}
            <div
                data-pad-crosshair="x"
                className="absolute inset-y-0 w-px bg-accent-lavender/30 group-has-[[aria-orientation=horizontal]:focus-visible]/pad:bg-accent-lavender forced-colors:bg-[CanvasText] forced-colors:group-has-[[aria-orientation=horizontal]:focus-visible]/pad:bg-[Highlight]"
                style={{ left: puckLeft }}
            />
            <div
                data-pad-crosshair="y"
                className="absolute inset-x-0 h-px bg-accent-lavender/30 group-has-[[aria-orientation=vertical]:focus-visible]/pad:bg-accent-lavender forced-colors:bg-[CanvasText] forced-colors:group-has-[[aria-orientation=vertical]:focus-visible]/pad:bg-[Highlight]"
                style={{ top: puckTop }}
            />
            {children}
            <div
                data-pad-puck
                className={hollow ? PAD_HOLLOW_PUCK_CLASS_NAME : PAD_PUCK_CLASS_NAME}
                style={{ left: puckLeft, top: puckTop }}
            />
        </div>
    );
};
