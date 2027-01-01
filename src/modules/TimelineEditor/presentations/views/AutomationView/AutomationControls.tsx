import { type KeyboardEvent, type ReactElement, useState } from 'react';

import { Plus } from 'lucide-react';

import { DawEyebrowLabel } from '#/components/daw/DawEyebrowLabel';
import { PICK_ONE_ROW_CLASS_NAMES } from '#/components/daw/rowState';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';
import {
    MENU_ENTRY_CLASS_NAME,
    MENU_ENTRY_TONE_CLASS_NAME,
    MENU_MARGIN_SLOT_CLASS_NAME,
    MENU_PANEL_CLASS_NAME,
} from '#/utils/Styles/menuShape';
import { READABLE_WHEN_UNAVAILABLE_CLASS_NAME } from '#/utils/Styles/readableText';

import { type AutomationMode } from '../../../models/TrackViewTypes';
import { AUTOMATION_MODE_CONFIG } from '../../helpers/automationViewHelpers';

export const AUTOMATION_MODE_OPTIONS: { value: AutomationMode; label: string }[] = [
    { value: 'read', label: 'Read' },
    { value: 'touch', label: 'Touch' },
    { value: 'latch', label: 'Latch' },
    { value: 'write', label: 'Write' },
    { value: 'off', label: 'Off' },
];

type AutomationParamOption = {
    id: string;
    name: string;
    unavailableReason?: string;
};

// The dropdown owns Escape while open, so it does not also reach the window
// shortcut layer behind it.
const closeMenuOnEscape = (event: KeyboardEvent, open: boolean, setOpen: (open: boolean) => void): void => {
    if (!open || event.key !== 'Escape') {
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    setOpen(false);
};

// A pointer press outside the open dropdown closes it; the same transparent
// native button `DawContextMenuSurface` lays under its menus.
const MenuBackdrop = ({ onClose }: { onClose: () => void }): ReactElement => (
    <button
        type="button"
        aria-label="Close menu"
        className="fixed inset-0 z-40 cursor-default appearance-none border-0 bg-transparent p-0"
        onClick={(event) => {
            event.stopPropagation();
            onClose();
        }}
    />
);

type AutomationModeControlProps = {
    automationMode: AutomationMode;
    laneCount: number;
    onModeChange: (mode: AutomationMode) => void;
    align?: 'left' | 'right';
    className?: string;
};

const AutomationModeOption = ({
    option,
    selected,
    onSelect,
}: {
    option: (typeof AUTOMATION_MODE_OPTIONS)[number];
    selected: boolean;
    onSelect: () => void;
}): ReactElement => {
    const config = AUTOMATION_MODE_CONFIG[option.value];

    return (
        <Button
            variant="bare"
            size="bare"
            type="button"
            className={cn(
                MENU_ENTRY_CLASS_NAME,
                'flex w-full items-center text-left transition-colors hover:bg-accent/50',
                selected ? cn('font-medium', PICK_ONE_ROW_CLASS_NAMES.selected) : MENU_ENTRY_TONE_CLASS_NAME
            )}
            onClick={(event) => {
                event.stopPropagation();
                onSelect();
            }}
        >
            <span
                className={cn(MENU_MARGIN_SLOT_CLASS_NAME, 'rounded-full')}
                style={{ backgroundColor: config.color }}
            />
            <span style={{ color: selected ? config.textColor : undefined }}>{option.label}</span>
        </Button>
    );
};

export const AutomationModeControl = ({
    automationMode,
    laneCount,
    onModeChange,
    align = 'left',
    className,
}: AutomationModeControlProps): ReactElement => {
    const [open, setOpen] = useState(false);
    const modeConfig = AUTOMATION_MODE_CONFIG[automationMode];
    const menuPositionClassName = align === 'right' ? 'right-0' : 'left-2';

    return (
        <div className={cn('relative flex items-center gap-1.5', className)}>
            <DawEyebrowLabel>Mode</DawEyebrowLabel>
            <Button
                variant="bare"
                size="bare"
                type="button"
                data-testid="automation-mode-button"
                className={cn(
                    'rounded px-1.5 py-0.5 text-[9px] font-bold tracking-wider transition-colors',
                    automationMode === 'write' ? 'animate-pulse' : ''
                )}
                style={{
                    backgroundColor: `${modeConfig.color}20`,
                    color: modeConfig.textColor,
                    border: `1px solid ${modeConfig.color}40`,
                }}
                onClick={(event) => {
                    event.stopPropagation();
                    setOpen(!open);
                }}
                onKeyDown={(event) => closeMenuOnEscape(event, open, setOpen)}
                aria-haspopup="menu"
                aria-expanded={open}
                aria-label={`Automation mode: ${automationMode}`}
            >
                {modeConfig.label}
            </Button>

            {open ? (
                <>
                    <MenuBackdrop onClose={() => setOpen(false)} />
                    <div
                        className={cn(
                            'daw-floating-surface absolute top-full z-50 mt-1 min-w-[100px]',
                            MENU_PANEL_CLASS_NAME,
                            menuPositionClassName
                        )}
                        role="menu"
                        tabIndex={-1}
                        onKeyDown={(event) => closeMenuOnEscape(event, open, setOpen)}
                    >
                        {AUTOMATION_MODE_OPTIONS.map((option) => (
                            <AutomationModeOption
                                key={option.value}
                                option={option}
                                selected={automationMode === option.value}
                                onSelect={() => {
                                    onModeChange(option.value);
                                    setOpen(false);
                                }}
                            />
                        ))}
                    </div>
                </>
            ) : null}

            <span className="ml-auto text-[9px] text-muted-foreground">
                {laneCount} lane{laneCount !== 1 ? 's' : ''}
            </span>
        </div>
    );
};

type AutomationAddLaneControlProps = {
    params: AutomationParamOption[];
    onAdd: (paramId: string, paramName: string) => void;
    showAvailableCount?: boolean;
    className?: string;
};

export const AutomationAddLaneControl = ({
    params,
    onAdd,
    showAvailableCount = false,
    className,
}: AutomationAddLaneControlProps): ReactElement => {
    const [open, setOpen] = useState(false);
    const availableCount = params.filter((param) => !param.unavailableReason).length;

    return (
        <div className={cn('relative flex items-center gap-2', className)}>
            <Button
                variant="ghost"
                size="xs"
                type="button"
                onClick={() => setOpen((current) => !current)}
                onKeyDown={(event) => closeMenuOnEscape(event, open, setOpen)}
                aria-haspopup="menu"
                aria-expanded={open}
            >
                <Plus className="size-3" />
                Add Lane
            </Button>
            {showAvailableCount && params.length > 0 ? (
                <span className="ml-auto text-[9px] text-muted-foreground">{availableCount} available</span>
            ) : null}

            {open ? (
                <>
                    <MenuBackdrop onClose={() => setOpen(false)} />
                    <div
                        className={cn(
                            'daw-floating-surface absolute left-0 top-full z-50 mt-1 max-h-[300px] min-w-[200px] overflow-y-auto',
                            MENU_PANEL_CLASS_NAME
                        )}
                        role="menu"
                        tabIndex={-1}
                        onKeyDown={(event) => closeMenuOnEscape(event, open, setOpen)}
                    >
                        <DawEyebrowLabel className="block py-1 pl-[26px] pr-2 text-[8px]">
                            Add parameter
                        </DawEyebrowLabel>
                        <div className="max-h-[200px] overflow-y-auto">
                            {params.map((param) => (
                                <Button
                                    variant="bare"
                                    size="bare"
                                    type="button"
                                    key={param.id}
                                    disabled={Boolean(param.unavailableReason)}
                                    aria-label={
                                        param.unavailableReason
                                            ? `${param.name} Unavailable: ${param.unavailableReason}`
                                            : undefined
                                    }
                                    className={cn(
                                        MENU_ENTRY_CLASS_NAME,
                                        MENU_ENTRY_TONE_CLASS_NAME,
                                        'flex w-full items-center text-left transition-colors hover:bg-accent/50'
                                    )}
                                    onClick={() => {
                                        onAdd(param.id, param.name);
                                        setOpen(false);
                                    }}
                                >
                                    <Plus
                                        className={cn(
                                            MENU_MARGIN_SLOT_CLASS_NAME,
                                            'text-muted-foreground',
                                            param.unavailableReason && 'text-label-unavailable'
                                        )}
                                    />
                                    <span className="min-w-0 whitespace-normal">
                                        {param.name}
                                        {param.unavailableReason ? (
                                            <span
                                                className={cn(
                                                    'block text-[10px]',
                                                    READABLE_WHEN_UNAVAILABLE_CLASS_NAME
                                                )}
                                            >
                                                Unavailable: {param.unavailableReason}
                                            </span>
                                        ) : null}
                                    </span>
                                </Button>
                            ))}
                            {params.length === 0 ? (
                                <div className="py-2 pl-[26px] pr-2 text-xs italic text-muted-foreground">
                                    All parameters have lanes
                                </div>
                            ) : null}
                        </div>
                    </div>
                </>
            ) : null}
        </div>
    );
};
