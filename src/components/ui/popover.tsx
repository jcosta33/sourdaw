import { type ComponentPropsWithoutRef, type ElementRef, type Ref } from 'react';

import { Popover as PopoverPrimitive } from 'radix-ui';

import { leaveEscapeToPendingEdit } from '#/components/ui/pending-edit-escape';
import { usePortalContainer } from '#/components/ui/portalContainer';
import { cn } from '#/utils/Styles/cn';

const Popover = PopoverPrimitive.Root;

const PopoverTrigger = PopoverPrimitive.Trigger;

type PopoverContentProps = ComponentPropsWithoutRef<typeof PopoverPrimitive.Content> & {
    ref?: Ref<ElementRef<typeof PopoverPrimitive.Content>>;
    container?: ComponentPropsWithoutRef<typeof PopoverPrimitive.Portal>['container'];
};

function PopoverContent({
    className,
    align = 'center',
    sideOffset = 6,
    container,
    ref,
    onEscapeKeyDown,
    ...props
}: PopoverContentProps) {
    const portalContainer = usePortalContainer();

    return (
        <PopoverPrimitive.Portal container={container ?? portalContainer ?? undefined}>
            <PopoverPrimitive.Content
                ref={ref}
                align={align}
                sideOffset={sideOffset}
                collisionPadding={12}
                className={cn(
                    'daw-floating-surface z-50 max-h-[min(28rem,var(--radix-popover-content-available-height))] max-w-[calc(100vw-1.5rem)] overflow-auto rounded-[5px] p-2 text-popover-foreground outline-none',
                    className
                )}
                onEscapeKeyDown={leaveEscapeToPendingEdit(onEscapeKeyDown)}
                {...props}
            />
        </PopoverPrimitive.Portal>
    );
}
PopoverContent.displayName = PopoverPrimitive.Content.displayName;

const PopoverAnchor = PopoverPrimitive.Anchor;

export { Popover, PopoverTrigger, PopoverContent, PopoverAnchor };
