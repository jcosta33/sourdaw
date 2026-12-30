import { type ReactElement, type ReactNode, useId } from 'react';

import { RadioGroup } from 'radix-ui';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

/** One setting: its name left of its control. The right column of names is the wider one. */
export const ExportSettingRow = ({
    name,
    column,
    children,
}: {
    name: ReactNode;
    column: 'left' | 'right';
    children: ReactNode;
}): ReactElement => (
    <div
        className={cn(
            'grid items-center',
            column === 'left' && 'grid-cols-[88px_minmax(0,1fr)] @min-[560px]:col-start-1',
            column === 'right' && 'grid-cols-[112px_minmax(0,1fr)] @min-[560px]:col-start-2'
        )}
    >
        <div className="pr-2 text-xs leading-4 text-text-secondary">{name}</div>
        <div className="relative min-w-0">{children}</div>
    </div>
);

type ExportSegment<Value> = {
    value: Value;
    label: string;
    /** What the choice means: its tooltip and its accessible description. */
    help?: string;
};

type ExportSegmentsProps<Value> = {
    name: string;
    value: Value | undefined;
    segments: readonly ExportSegment<Value>[];
    disabled: boolean;
    /** Give every segment the same share of the row. */
    fill: boolean;
    describedBy?: string;
    title?: string;
    onChoose: (value: Value) => void;
};

/** One choice as a radio group: a single Tab stop whose arrow keys move and choose. */
export const ExportSegments = <Value extends string | number>({
    name,
    value,
    segments,
    disabled,
    fill,
    describedBy,
    title,
    onChoose,
}: ExportSegmentsProps<Value>): ReactElement => {
    const helpId = useId();
    return (
        <>
            <RadioGroup.Root
                asChild
                aria-label={name}
                aria-describedby={describedBy}
                value={String(value ?? '')}
                disabled={disabled}
            >
                <DawKeySlot fullWidth={fill} title={title}>
                    {segments.map((segment) => (
                        <RadioGroup.Item key={segment.value} value={String(segment.value)} asChild>
                            {/* On click, not on change: choosing the shown value again still writes it. */}
                            <Button
                                variant="segment"
                                size="xs"
                                title={segment.help}
                                aria-describedby={segment.help ? `${helpId}-${segment.value}` : undefined}
                                onClick={() => onChoose(segment.value)}
                            >
                                {segment.label}
                            </Button>
                        </RadioGroup.Item>
                    ))}
                </DawKeySlot>
            </RadioGroup.Root>
            {segments.map((segment) =>
                segment.help ? (
                    <span key={segment.value} id={`${helpId}-${segment.value}`} className="sr-only">
                        {segment.help}
                    </span>
                ) : null
            )}
        </>
    );
};
