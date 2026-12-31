import { type MouseEvent, type ReactElement } from 'react';

import { TooltipProvider } from '#/components/ui/tooltip';
import { cn } from '#/utils/Styles/cn';

import { windowChromeControls } from '../../../useCases/windowChrome';
import { TITLEBAR_NO_DRAG_SELECTOR } from '../../helpers/titlebarDragRegion';

import { WindowControls } from './WindowControls';

/**
 * The strip a desktop window is moved by where no transport bar is drawn, with the window buttons of the frameless
 * build at its end. The browser build and a natively framed window draw nothing.
 */
export const UnlitTitleStrip = (): ReactElement | null => {
    const { frameless, windowControlsOverlay } = windowChromeControls();
    if (!frameless && !windowControlsOverlay) {
        return null;
    }

    const toggleMaximizeOnDoubleClick = (event: MouseEvent<HTMLElement>): void => {
        const target = event.target;
        if (!frameless || (target instanceof Element && target.closest(TITLEBAR_NO_DRAG_SELECTOR) !== null)) {
            return;
        }
        void windowChromeControls().toggleMaximize();
    };

    return (
        <div
            role="presentation"
            data-title-strip
            data-testid="unlit-title-strip"
            className={cn(
                'flex h-7 shrink-0 items-center justify-end',
                frameless && 'desktop-titlebar-region--frameless',
                windowControlsOverlay && 'desktop-titlebar-region--overlay'
            )}
            onDoubleClick={toggleMaximizeOnDoubleClick}
        >
            <TooltipProvider>
                <WindowControls />
            </TooltipProvider>
        </div>
    );
};
