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

const STRIP_WIDTHS = [
    { width: 'narrow', label: 'Narrow' },
    { width: 'normal', label: 'Normal' },
    { width: 'wide', label: 'Wide' },
] as const;

/** What the strips show: the sections beside them and how wide they are. The menu stays open on these. */
export const MixerViewMenuItems = (): ReactElement => {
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
                >
                    {label}
                </DropdownMenuCheckboxItem>
            ))}
            <DropdownMenuSeparator />
            <Row justify="between" gap={2} className="py-0.5 pl-8 pr-1" data-testid="mixer-channel-width">
                <span id={stripsLabelId} className="text-caption text-text-primary">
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
                            className="min-h-6 justify-center px-2 py-0.5 text-choice-idle data-[state=checked]:bg-choice-fill data-[state=checked]:text-choice data-[state=checked]:daw-forced-on [&>span]:hidden"
                            onSelect={(event) => {
                                event.preventDefault();
                                setChannelStripWidth(width);
                            }}
                        >
                            {label}
                        </DropdownMenuRadioItem>
                    ))}
                </DropdownMenuRadioGroup>
            </Row>
        </>
    );
};
