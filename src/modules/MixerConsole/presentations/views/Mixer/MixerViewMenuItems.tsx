import { type ReactElement } from 'react';

import { DropdownMenuSegmentRow } from '#/components/daw/DropdownMenuSegmentRow';
import { DropdownMenuCheckboxItem, DropdownMenuSeparator } from '#/components/ui/dropdown-menu';
import { setChannelStripWidth, toggleMixerSection } from '#/modules/WorkspaceShell/useCases';

import { useWorkspaceState } from '../../hooks/useWorkspaceState';

import { type MixerSnapshotsControls } from './useMixerSnapshots';

const STRIP_WIDTHS = [
    { value: 'narrow', label: 'Narrow' },
    { value: 'normal', label: 'Normal' },
    { value: 'wide', label: 'Wide' },
] as const;

type MixerViewMenuItemsProps = {
    itemPointerProps: MixerSnapshotsControls['itemPointerProps'];
};

/** What the strips show: the sections beside them and how wide they are. The menu stays open on these. */
export const MixerViewMenuItems = ({ itemPointerProps }: MixerViewMenuItemsProps): ReactElement => {
    const { channelStripWidth, mixerInsertsShown, mixerSendsShown, mixerRoutingShown } = useWorkspaceState();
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
            <div data-testid="mixer-channel-width">
                <DropdownMenuSegmentRow
                    label="Strips"
                    options={STRIP_WIDTHS}
                    value={channelStripWidth}
                    onChange={setChannelStripWidth}
                    itemPointerProps={itemPointerProps}
                />
            </div>
        </>
    );
};
