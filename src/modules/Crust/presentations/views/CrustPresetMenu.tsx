import { Fragment, type ReactElement } from 'react';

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

import { CRUST_PRESET_GROUPS, CRUST_PRESETS } from '../../useCases/crustPresets';
import { selectCrustFactoryPreset } from '../../useCases/selectCrustFactoryPreset';

/** The "Presets" key and its list. The checked row is the preset the window names, if it names one. */
export const CrustPresetMenu = ({ deviceId, presetName }: { deviceId: string; presetName: string }): ReactElement => {
    const checkedId = CRUST_PRESETS.find((preset) => preset.name === presetName)?.id ?? '';

    return (
        <DropdownMenu>
            <DropdownMenuTrigger asChild>
                <Button type="button" size="panel" className="mr-3.5">
                    Presets
                </Button>
            </DropdownMenuTrigger>
            {/* The menu dismisses itself on Escape; the press stops there instead of reaching the window. */}
            <DropdownMenuContent align="start" onEscapeKeyDown={(event) => event.stopPropagation()}>
                <DropdownMenuRadioGroup
                    value={checkedId}
                    onValueChange={(presetId) => {
                        void selectCrustFactoryPreset(deviceId, presetId);
                    }}
                >
                    {CRUST_PRESET_GROUPS.map(({ category, presets }, groupIndex) => (
                        <Fragment key={category}>
                            {groupIndex > 0 ? <DropdownMenuSeparator /> : null}
                            <DropdownMenuLabel>{category}</DropdownMenuLabel>
                            {presets.map((preset) => (
                                <DropdownMenuRadioItem key={preset.id} value={preset.id}>
                                    {preset.name}
                                </DropdownMenuRadioItem>
                            ))}
                        </Fragment>
                    ))}
                </DropdownMenuRadioGroup>
            </DropdownMenuContent>
        </DropdownMenu>
    );
};
