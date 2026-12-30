import { Fragment, type ReactElement } from 'react';

import { ChevronDown } from 'lucide-react';

import { Button } from '#/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuLabel,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '#/components/ui/dropdown-menu';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { type CrustStreamingPreset } from '../../models/CrustPatch';
import {
    getLufsTarget,
    getStreamingPresetLabel,
    STREAMING_PRESET_GROUPS,
    STREAMING_PRESETS,
    type StreamingPreset,
} from '../helpers/crustStreamingTargets';

/** The loudness target: its printed name, and a recessed field that opens the targets. */
export const CrustTargetMenu = ({
    selected,
    onSelect,
}: {
    selected: CrustStreamingPreset;
    onSelect: (preset: StreamingPreset) => void;
}): ReactElement => {
    const label = getStreamingPresetLabel(selected);
    const lufsTarget = getLufsTarget(selected);
    const loudness = lufsTarget === null ? '' : `, ${lufsTarget} LUFS`;

    function choose(presetId: string): void {
        const preset = STREAMING_PRESETS.find((entry) => entry.id === presetId);
        if (preset) {
            onSelect(preset);
        }
    }

    return (
        <div className="flex items-center gap-2.5">
            <span className="text-[11px] text-text-tertiary">Target</span>
            <DropdownMenu>
                <DropdownMenuTrigger asChild>
                    <Button
                        type="button"
                        variant="bare"
                        size="bare"
                        aria-label={`Loudness target: ${label}${loudness}`}
                        className={cn(
                            'daw-recess flex h-7 items-center gap-1.5 whitespace-nowrap rounded-sm pl-2.5 pr-1.5 text-xs focus-visible:ring-1 focus-visible:ring-ring',
                            FORCED_EDGE_CLASS_NAME
                        )}
                    >
                        {label}
                        <ChevronDown className="size-3 text-text-tertiary" aria-hidden="true" />
                    </Button>
                </DropdownMenuTrigger>
                {/* The menu dismisses itself on Escape; the press stops there instead of reaching the window. */}
                <DropdownMenuContent align="start" onEscapeKeyDown={(event) => event.stopPropagation()}>
                    <DropdownMenuRadioGroup value={selected} onValueChange={choose}>
                        {STREAMING_PRESET_GROUPS.map(({ group, presets }, groupIndex) => (
                            <Fragment key={group}>
                                {groupIndex > 0 ? <DropdownMenuSeparator /> : null}
                                <DropdownMenuLabel>{group}</DropdownMenuLabel>
                                {presets.map((preset) => (
                                    <DropdownMenuRadioItem key={preset.id} value={preset.id}>
                                        <span className="mr-4">{preset.label}</span>
                                        {/* Choosing Custom sets neither figure, so it shows neither. */}
                                        {preset.id === 'custom' ? null : (
                                            <span className="ml-auto text-[11px] tabular-nums text-text-tertiary">
                                                {preset.lufsTarget} LUFS · TP {preset.tpCeiling.toFixed(1)}
                                            </span>
                                        )}
                                    </DropdownMenuRadioItem>
                                ))}
                            </Fragment>
                        ))}
                    </DropdownMenuRadioGroup>
                </DropdownMenuContent>
            </DropdownMenu>
        </div>
    );
};
