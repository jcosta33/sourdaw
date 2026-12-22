/**
 * Frame for the dark instrument screens. The screen colour is flat and the inset
 * shadow sits on an overlay above the content, so labels drawn near the edges stay clear.
 */
import { type HTMLAttributes, type ReactElement, type Ref } from 'react';

import { cn } from '#/utils/Styles/cn';

type ScreenFrameProps = HTMLAttributes<HTMLDivElement> & {
    ref?: Ref<HTMLDivElement>;
};

export const ScreenFrame = ({ className, children, ...props }: ScreenFrameProps): ReactElement => (
    <div
        className={cn(
            'relative overflow-hidden rounded-sm bg-[var(--color-screen)] shadow-[0_1px_0_var(--color-light-edge)]',
            className
        )}
        {...props}
    >
        {children}
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 rounded-sm shadow-elevation-inset" />
    </div>
);
