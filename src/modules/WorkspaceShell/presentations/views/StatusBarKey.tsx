import { type ComponentProps, type ReactElement } from 'react';

import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

type StatusBarKeyProps = Omit<ComponentProps<typeof Button>, 'variant' | 'size'>;

/**
 * A status bar word that is also a key: the negative margin keeps its text on the bar's spacing. It hands its
 * ref and props on, so that a popover or tooltip trigger can be it.
 */
export const StatusBarKey = ({ className, ...props }: StatusBarKeyProps): ReactElement => (
    <Button
        variant="ghost"
        size="xs"
        className={cn(
            // Its words are never cut off: the bar wraps instead. No key is wider than the bar.
            '-mx-[7px] h-4 max-w-full text-text-tertiary focus-visible:ring-inset',
            // Forced colours drop the ring, and their outline would stand outside a key that fills the bar.
            'focus-visible:daw-forced-focus',
            // The bar's narrow gap leaves no room for the full overhang without two keys overlapping.
            '@max-[680px]:-mx-[3px] @max-[680px]:px-[3px]',
            className
        )}
        {...props}
    />
);
