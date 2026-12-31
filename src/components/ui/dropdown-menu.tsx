import {
    type ComponentPropsWithoutRef,
    createContext,
    type ElementRef,
    type HTMLAttributes,
    type Ref,
    use,
} from 'react';

import * as DropdownMenuPrimitive from '@radix-ui/react-dropdown-menu';
import { Check, ChevronRight, Circle } from 'lucide-react';

import { Row } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';
import {
    MENU_ENTRY_CLASS_NAME,
    MENU_ENTRY_TONE_CLASS_NAME,
    MENU_MARGIN_SLOT_CLASS_NAME,
    MENU_PANEL_CLASS_NAME,
    MENU_SEPARATOR_CLASS_NAME,
} from '#/utils/Styles/menuShape';

const DropdownMenu = DropdownMenuPrimitive.Root;

const DropdownMenuTrigger = DropdownMenuPrimitive.Trigger;

const DropdownMenuGroup = DropdownMenuPrimitive.Group;

const DropdownMenuPortal = DropdownMenuPrimitive.Portal;

const DropdownMenuSub = DropdownMenuPrimitive.Sub;

const DropdownMenuRadioValueContext = createContext<string | undefined>(undefined);

type DropdownMenuRadioGroupProps = ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.RadioGroup> & {
    ref?: Ref<ElementRef<typeof DropdownMenuPrimitive.RadioGroup>>;
};

function DropdownMenuRadioGroup({ value, ref, ...props }: DropdownMenuRadioGroupProps) {
    return (
        <DropdownMenuRadioValueContext value={value}>
            <DropdownMenuPrimitive.RadioGroup ref={ref} value={value} {...props} />
        </DropdownMenuRadioValueContext>
    );
}
DropdownMenuRadioGroup.displayName = DropdownMenuPrimitive.RadioGroup.displayName;

type DropdownMenuSubTriggerProps = ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.SubTrigger> & {
    ref?: Ref<ElementRef<typeof DropdownMenuPrimitive.SubTrigger>>;
};

function DropdownMenuSubTrigger({ className, children, ref, ...props }: DropdownMenuSubTriggerProps) {
    return (
        <DropdownMenuPrimitive.SubTrigger
            ref={ref}
            className={cn(
                'flex cursor-default select-none items-center gap-2 outline-none transition-[background,color,box-shadow] [&_svg]:pointer-events-none',
                MENU_ENTRY_TONE_CLASS_NAME,
                'focus:bg-accent focus:text-text-primary data-[state=open]:bg-accent',
                'data-[disabled]:pointer-events-none data-[disabled]:text-label-unavailable',
                // Icons take the margin slot. The chevron is the last child and stays at the right edge.
                '[&>svg:not(:last-child)]:absolute [&>svg:not(:last-child)]:left-[7px] [&>svg:not(:last-child)]:top-1/2 [&>svg:not(:last-child)]:size-3 [&>svg:not(:last-child)]:-translate-y-1/2 [&>svg:not(:last-child)]:shrink-0',
                MENU_ENTRY_CLASS_NAME,
                className
            )}
            {...props}
        >
            {children}
            <ChevronRight
                className={cn('ml-auto size-3', props.disabled ? 'text-label-unavailable' : 'text-text-tertiary')}
            />
        </DropdownMenuPrimitive.SubTrigger>
    );
}
DropdownMenuSubTrigger.displayName = DropdownMenuPrimitive.SubTrigger.displayName;

type DropdownMenuSubContentProps = ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.SubContent> & {
    ref?: Ref<ElementRef<typeof DropdownMenuPrimitive.SubContent>>;
};

function DropdownMenuSubContent({ className, ref, ...props }: DropdownMenuSubContentProps) {
    return (
        <DropdownMenuPrimitive.SubContent
            ref={ref}
            className={cn(
                'daw-floating-surface z-50 min-w-[10rem] overflow-hidden text-popover-foreground',
                MENU_PANEL_CLASS_NAME,
                'data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0',
                'data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2',
                'data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 origin-[--radix-dropdown-menu-content-transform-origin]',
                className
            )}
            {...props}
        />
    );
}
DropdownMenuSubContent.displayName = DropdownMenuPrimitive.SubContent.displayName;

type DropdownMenuContentProps = ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Content> & {
    ref?: Ref<ElementRef<typeof DropdownMenuPrimitive.Content>>;
};

function DropdownMenuContent({ className, sideOffset = 6, ref, ...props }: DropdownMenuContentProps) {
    return (
        <DropdownMenuPrimitive.Portal>
            <DropdownMenuPrimitive.Content
                ref={ref}
                sideOffset={sideOffset}
                className={cn(
                    'daw-floating-surface z-50 max-h-[min(28rem,var(--radix-dropdown-menu-content-available-height))] min-w-[10rem] overflow-y-auto overflow-x-hidden text-popover-foreground',
                    MENU_PANEL_CLASS_NAME,
                    'data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0',
                    'data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2',
                    'data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 origin-[--radix-dropdown-menu-content-transform-origin]',
                    className
                )}
                {...props}
            />
        </DropdownMenuPrimitive.Portal>
    );
}
DropdownMenuContent.displayName = DropdownMenuPrimitive.Content.displayName;

type DropdownMenuItemProps = ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Item> & {
    ref?: Ref<ElementRef<typeof DropdownMenuPrimitive.Item>>;
};

function DropdownMenuItem({ className, ref, ...props }: DropdownMenuItemProps) {
    return (
        <DropdownMenuPrimitive.Item
            ref={ref}
            className={cn(
                'flex cursor-default select-none items-center outline-none transition-[background,color,box-shadow]',
                MENU_ENTRY_TONE_CLASS_NAME,
                'focus:bg-accent focus:text-text-primary data-[disabled]:pointer-events-none data-[disabled]:text-label-unavailable',
                // Icons take the margin slot, so they never push the label.
                '[&>svg]:absolute [&>svg]:left-[7px] [&>svg]:top-1/2 [&>svg]:size-3 [&>svg]:-translate-y-1/2 [&>svg]:shrink-0',
                MENU_ENTRY_CLASS_NAME,
                className
            )}
            {...props}
        />
    );
}
DropdownMenuItem.displayName = DropdownMenuPrimitive.Item.displayName;

type DropdownMenuCheckboxItemProps = ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.CheckboxItem> & {
    ref?: Ref<ElementRef<typeof DropdownMenuPrimitive.CheckboxItem>>;
};

function DropdownMenuCheckboxItem({ className, children, checked, ref, ...props }: DropdownMenuCheckboxItemProps) {
    const chosen = checked === true;

    return (
        <DropdownMenuPrimitive.CheckboxItem
            ref={ref}
            className={cn(
                'flex cursor-default select-none items-center outline-none transition-[background,color]',
                'focus:bg-accent focus:text-text-primary data-[disabled]:pointer-events-none',
                chosen
                    ? 'daw-quiet-chosen text-text-primary data-[disabled]:text-(--quiet-label)'
                    : cn(MENU_ENTRY_TONE_CLASS_NAME, 'data-[disabled]:text-label-unavailable'),
                MENU_ENTRY_CLASS_NAME,
                className
            )}
            checked={checked}
            {...props}
        >
            <Row as="span" justify="center" className={MENU_MARGIN_SLOT_CLASS_NAME}>
                <DropdownMenuPrimitive.ItemIndicator>
                    <Check className="size-3" />
                </DropdownMenuPrimitive.ItemIndicator>
            </Row>
            {children}
        </DropdownMenuPrimitive.CheckboxItem>
    );
}
DropdownMenuCheckboxItem.displayName = DropdownMenuPrimitive.CheckboxItem.displayName;

type DropdownMenuRadioItemProps = ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.RadioItem> & {
    ref?: Ref<ElementRef<typeof DropdownMenuPrimitive.RadioItem>>;
};

function DropdownMenuRadioItem({ className, children, ref, ...props }: DropdownMenuRadioItemProps) {
    const radioValue = use(DropdownMenuRadioValueContext);
    const chosen = props.value === radioValue;

    return (
        <DropdownMenuPrimitive.RadioItem
            ref={ref}
            className={cn(
                'flex cursor-default select-none items-center outline-none transition-[background,color]',
                'focus:bg-accent focus:text-text-primary data-[disabled]:pointer-events-none',
                chosen
                    ? 'daw-quiet-chosen text-text-primary data-[disabled]:text-(--quiet-label)'
                    : cn(MENU_ENTRY_TONE_CLASS_NAME, 'data-[disabled]:text-label-unavailable'),
                MENU_ENTRY_CLASS_NAME,
                className
            )}
            {...props}
        >
            <Row as="span" justify="center" className={cn(MENU_MARGIN_SLOT_CLASS_NAME, 'text-choice')}>
                <DropdownMenuPrimitive.ItemIndicator>
                    <Circle className="icon-dot h-2 w-2 fill-current" />
                </DropdownMenuPrimitive.ItemIndicator>
            </Row>
            {children}
        </DropdownMenuPrimitive.RadioItem>
    );
}
DropdownMenuRadioItem.displayName = DropdownMenuPrimitive.RadioItem.displayName;

type DropdownMenuLabelProps = ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Label> & {
    ref?: Ref<ElementRef<typeof DropdownMenuPrimitive.Label>>;
};

function DropdownMenuLabel({ className, ref, ...props }: DropdownMenuLabelProps) {
    return (
        <DropdownMenuPrimitive.Label
            ref={ref}
            className={cn('py-1.5 pl-[26px] pr-2 text-caption font-medium text-text-tertiary', className)}
            {...props}
        />
    );
}
DropdownMenuLabel.displayName = DropdownMenuPrimitive.Label.displayName;

type DropdownMenuSeparatorProps = ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Separator> & {
    ref?: Ref<ElementRef<typeof DropdownMenuPrimitive.Separator>>;
};

function DropdownMenuSeparator({ className, ref, ...props }: DropdownMenuSeparatorProps) {
    return (
        <DropdownMenuPrimitive.Separator ref={ref} className={cn(MENU_SEPARATOR_CLASS_NAME, className)} {...props} />
    );
}
DropdownMenuSeparator.displayName = DropdownMenuPrimitive.Separator.displayName;

const DropdownMenuShortcut = ({ className, ...props }: HTMLAttributes<HTMLSpanElement>) => {
    return <span className={cn('ml-auto pl-4 text-caption text-text-tertiary', className)} {...props} />;
};
DropdownMenuShortcut.displayName = 'DropdownMenuShortcut';

export {
    DropdownMenu,
    DropdownMenuTrigger,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuCheckboxItem,
    DropdownMenuRadioItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuShortcut,
    DropdownMenuGroup,
    DropdownMenuPortal,
    DropdownMenuSub,
    DropdownMenuSubContent,
    DropdownMenuSubTrigger,
    DropdownMenuRadioGroup,
};
