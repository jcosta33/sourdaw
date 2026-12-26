import { type MouseEvent, type ReactElement } from 'react';

type TitlebarStripProps = {
    frameless: boolean;
    overlay: boolean;
    onDoubleClick: (event: MouseEvent<HTMLElement>) => void;
};

/**
 * The window margin above the project plate. On both desktop chromes it still moves the window, as the
 * titlebar row below it does; the browser build has no window to move and draws nothing.
 */
export const TitlebarStrip = ({ frameless, overlay, onDoubleClick }: TitlebarStripProps): ReactElement | null => {
    if (!frameless && !overlay) {
        return null;
    }
    return (
        <div
            aria-hidden="true"
            className="desktop-titlebar-strip"
            data-testid="window-titlebar-strip"
            onDoubleClick={onDoubleClick}
        />
    );
};
