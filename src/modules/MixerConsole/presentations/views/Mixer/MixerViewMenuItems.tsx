import { type ReactElement, useId } from 'react';

import { Row } from '#/components/layout';
import {
    DropdownMenuCheckboxItem,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuSeparator,
} from '#/components/ui/dropdown-menu';
import { setChannelStripWidth, toggleMixerSection } from '#/modules/WorkspaceShell/useCases';

import { useWorkspaceState } from '../../hooks/useWorkspaceState';

import { type MixerSnapshotsControls } from './useMixerSnapshots';

const STRIP_WIDTHS = [
    { width: 'narrow', label: 'Narrow' },
    { width: 'normal', label: 'Normal' },
    { width: 'wide', label: 'Wide' },
] as const;

type MixerViewMenuItemsProps = {
    itemPointerProps: MixerSnapshotsControls['itemPointerProps'];
};

/** What the strips show: the sections beside them and how wide they are. The menu stays open on these. */
export const MixerViewMenuItems = ({ itemPointerProps }: MixerViewMenuItemsProps): ReactElement => {
    const { channelStripWidth, mixerInsertsShown, mixerSendsShown, mixerRoutingShown } = useWorkspaceState();
    const stripsLabelId = useId();
    const sections = [
        { section: 'inserts', label: 'Inserts', shown: mixerInsertsShown },
        { section: 'sends', label: 'Sends', shown: mixerSendsShown },
        { section: 'routing', label: 'Inputs and Outputs', shown: mixerRoutingShown },
    ] as const;

    return (
        <>
            {sections.map(({ section, label, shown }) => (
                <DropdownMenuCheckboxItem
                    key={section}
                    checked={shown}
                    onCheckedChange={() => toggleMixerSection(section)}
                    onSelect={(event) => event.preventDefault()}
                    {...itemPointerProps}
                >
                    {label}
                </DropdownMenuCheckboxItem>
            ))}
            <DropdownMenuSeparator />
            <Row justify="between" gap={2} className="py-0.5 pl-[26px] pr-1" data-testid="mixer-channel-width">
                <span id={stripsLabelId} className="text-caption text-text-tertiary">
                    Strips
                </span>
                <DropdownMenuRadioGroup
                    aria-labelledby={stripsLabelId}
                    value={channelStripWidth}
                    className="flex gap-0.5 rounded-md border border-border-soft p-0.5"
                >
                    {STRIP_WIDTHS.map(({ width, label }) => (
                        <DropdownMenuRadioItem
                            key={width}
                            value={width}
                            // The checked fill covers the menu's focus fill, so focus is a line of its own.
                            className="min-h-6 justify-center px-2 py-0.5 text-choice-idle focus:outline-solid focus:outline-1 focus:outline-ring data-[state=checked]:bg-choice-fill data-[state=checked]:text-choice data-[state=checked]:daw-forced-on [&>span]:hidden"
                            onSelect={(event) => {
                                event.preventDefault();
                                setChannelStripWidth(width);
                            }}
                            {...itemPointerProps}
                        >
                            {label}
                        </DropdownMenuRadioItem>
                    ))}
                </DropdownMenuRadioGroup>
            </Row>
        </>
    );
};
