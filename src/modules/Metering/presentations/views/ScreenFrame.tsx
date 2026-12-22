/**
 * Frame for the dark instrument screens. The screen edge is drawn outside the box
 * as a box shadow, so nothing covers the content and labels or meters at the edges stay clear.
 */
import { type HTMLAttributes, type ReactElement, type Ref } from 'react';

import { cn } from '#/utils/Styles/cn';

type ScreenFrameProps = HTMLAttributes<HTMLDivElement> & {
    ref?: Ref<HTMLDivElement>;
};

export const ScreenFrame = ({ className, children, ...props }: ScreenFrameProps): ReactElement => (
    <div
        className={cn(
            'relative overflow-hidden rounded-sm bg-[var(--color-screen)] shadow-[0_0_0_1px_var(--color-shadow-edge),0_1px_0_var(--color-light-edge)]',
            className
        )}
        {...props}
    >
        {children}
    </div>
);
