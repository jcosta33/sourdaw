import { type ReactElement } from 'react';

import { LatchButton } from '#/components/daw/LatchButton';
import { toggleMixerSection } from '#/modules/WorkspaceShell/useCases';

import { useWorkspaceState } from '../../hooks/useWorkspaceState';

/** The keys that show or hide each section beside the strips. */
export const MixerSectionSwitches = (): ReactElement => {
    const { mixerInsertsShown, mixerSendsShown, mixerRoutingShown } = useWorkspaceState();
    const switches = [
        { section: 'inserts', label: 'Inserts', name: 'Show inserts', shown: mixerInsertsShown },
        { section: 'sends', label: 'Sends', name: 'Show sends', shown: mixerSendsShown },
        { section: 'routing', label: 'I/O', name: 'Show inputs and outputs', shown: mixerRoutingShown },
    ] as const;
    return (
        <>
            {switches.map(({ section, label, name, shown }) => (
                <LatchButton
                    key={section}
                    active={shown}
                    size="sm"
                    aria-label={name}
                    aria-pressed={shown}
                    onClick={() => toggleMixerSection(section)}
                >
                    {label}
                </LatchButton>
            ))}
        </>
    );
};
