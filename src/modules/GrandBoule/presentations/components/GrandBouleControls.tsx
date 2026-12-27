import { type ReactElement, type ReactNode, useRef } from 'react';

import { scrollGrandBouleControls } from '../helpers/scrollGrandBouleControls';

export const GrandBouleControls = ({ children }: { children: ReactNode }): ReactElement => {
    const regionRef = useRef<HTMLDivElement>(null);

    return (
        <div className="relative h-full min-h-0 min-w-0">
            <button
                type="button"
                className="sr-only focus-visible:not-sr-only focus-visible:absolute focus-visible:top-2 focus-visible:left-2 focus-visible:z-10 focus-visible:rounded-sm focus-visible:bg-primary focus-visible:px-3 focus-visible:py-1.5 focus-visible:text-sm focus-visible:text-primary-foreground"
                onClick={() => regionRef.current?.focus({ preventScroll: true })}
            >
                Focus Grand Boule controls
            </button>
            <div
                ref={regionRef}
                className="grand-boule-faceplate @container absolute inset-0 grid grid-cols-1 content-start gap-2 overflow-y-auto overscroll-contain rounded-xl p-2 focus-visible:outline focus-visible:-outline-offset-2 focus-visible:outline-ring"
                role="region"
                aria-label="Grand Boule controls"
                tabIndex={-1}
                onKeyDown={scrollGrandBouleControls}
            >
                {children}
            </div>
        </div>
    );
};
