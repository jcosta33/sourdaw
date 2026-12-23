/**
 * Frame for the dark instrument screens: a black inlay whose edge is the inset shadow. The shadow
 * lies under the content, so it does not cover labels or meters. Inside a `daw-display-surface`,
 * which is already a recess, the frame draws no shadow, so its lower light line does not show as a
 * stray edge.
 */
import { type HTMLAttributes, type ReactElement, type Ref } from 'react';

import { cn } from '#/utils/Styles/cn';

type ScreenFrameProps = HTMLAttributes<HTMLDivElement> & {
    ref?: Ref<HTMLDivElement>;
};

export const ScreenFrame = ({ className, children, ...props }: ScreenFrameProps): ReactElement => (
    <div
        data-screen
        className={cn(
            'relative overflow-hidden rounded-sm bg-[var(--color-screen)] shadow-elevation-inset in-[.daw-display-surface]:shadow-none',
            className
        )}
        {...props}
    >
        {children}
    </div>
);
