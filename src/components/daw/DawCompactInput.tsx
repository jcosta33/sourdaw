import { type ComponentProps, type ReactElement } from 'react';

import { Input } from '#/components/ui/input';
import { cn } from '#/utils/Styles/cn';

type DawCompactInputProps = Omit<ComponentProps<typeof Input>, 'size'> & {
    /**
     * `sidebar` is the size of a field in a side panel.
     * `inherit` takes the font size, line height and weight of the text around it.
     */
    size?: 'micro' | 'sm' | 'sidebar' | 'inherit';
    align?: 'left' | 'center' | 'right';
    monospace?: boolean;
};

const SIZE_CLASS_NAMES: Record<NonNullable<DawCompactInputProps['size']>, string> = {
    micro: 'h-6 px-2 text-xs',
    sm: 'h-7 px-[9px] text-xs',
    sidebar: 'h-[26px] rounded-sm py-0 pl-[9px] pr-[7px] text-xs',
    inherit: 'h-auto p-0 text-[length:inherit] leading-[inherit] [font-weight:inherit]',
};

const ALIGN_CLASS_NAMES: Record<NonNullable<DawCompactInputProps['align']>, string> = {
    left: 'text-left',
    center: 'text-center',
    right: 'text-right',
};

export const DawCompactInput = ({
    size = 'sm',
    align = 'left',
    monospace = false,
    className,
    ...props
}: DawCompactInputProps): ReactElement => (
    <Input
        className={cn(SIZE_CLASS_NAMES[size], ALIGN_CLASS_NAMES[align], monospace ? 'font-mono' : '', className)}
        {...props}
    />
);
