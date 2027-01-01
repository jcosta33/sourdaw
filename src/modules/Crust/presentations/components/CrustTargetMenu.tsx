import { Fragment, type ReactElement } from 'react';

import { DawPickButton } from '#/components/daw/DawPickButton';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuLabel,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '#/components/ui/dropdown-menu';

import { type CrustStreamingPreset } from '../../models/CrustPatch';
import { formatSignedDb, formatTarget } from '../helpers/crustReadouts';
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
                    <DawPickButton aria-label={`Loudness target: ${label}${loudness}`}>{label}</DawPickButton>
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
                                                {formatTarget(preset.lufsTarget)} · TP{' '}
                                                {formatSignedDb(preset.tpCeiling)}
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
