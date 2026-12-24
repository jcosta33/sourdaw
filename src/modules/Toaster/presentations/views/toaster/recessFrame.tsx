import { type ReactElement, type ReactNode } from 'react';

/**
 * A recess round a box that scrolls. A scroller paints its own inset shadow under its content, where a sticky
 * header or a scrolled row covers it, so the shadow is drawn over the content by this frame, which stays put.
 */
export const RecessFrame = ({ children }: { children: ReactNode }): ReactElement => (
    <div className="relative h-full">
        {children}
        <span
            aria-hidden="true"
            data-recess-edge=""
            className="pointer-events-none absolute inset-0 z-20 rounded-sm shadow-(--shadow-recess)"
        />
    </div>
);
