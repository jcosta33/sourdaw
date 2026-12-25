import { type ReactElement } from 'react';

import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { useStore } from '#/infra/store/useStore';
import { webMidiStore } from '#/modules/MIDI/stores';
import { getPlatformCapabilities } from '#/utils/platformCapabilities';

import { openPreferencesSection } from '../../useCases/dialogs/openPreferencesSection';

import { StatusBarKey } from './StatusBarKey';

type WebMidiState = NonNullable<typeof webMidiStore.value>;

const defaultWebMidiState: WebMidiState = {
    isSupported: false,
    inputs: [],
    selectedInputId: null,
    enumerationError: null,
    accessDenied: false,
    enumerationCompleted: false,
};

const DEVICE_NAME_MAX_LENGTH = 15;

const truncateDeviceName = (name: string): string => {
    if (name.length <= DEVICE_NAME_MAX_LENGTH) {
        return name;
    }
    return `${name.slice(0, DEVICE_NAME_MAX_LENGTH - 1)}…`;
};

export const MidiStatusBadge = (): ReactElement | null => {
    const state = useStore(webMidiStore, defaultWebMidiState);
    const midiDegradation = getPlatformCapabilities().degradations[0];
    const selected = state.inputs.find((input) => input.id === state.selectedInputId) ?? null;
    let label: string;
    let tooltipText: string;
    // The key's name opens with the words it shows; a device's name is spoken whole where the key cuts it.
    let spokenDeviceName: string | null = null;

    if (!state.isSupported) {
        label = 'MIDI unavailable';
        if (state.enumerationError) {
            tooltipText = `MIDI access failed: ${state.enumerationError}`;
        } else {
            tooltipText = midiDegradation?.message ?? 'MIDI access unavailable';
        }
    } else if (state.accessDenied) {
        label = 'MIDI blocked';
        tooltipText = 'MIDI access was not allowed for this site';
    } else if (state.enumerationError) {
        label = 'MIDI error';
        tooltipText = `MIDI inputs could not be listed: ${state.enumerationError}`;
    } else if (selected) {
        label = truncateDeviceName(selected.name);
        spokenDeviceName = selected.name;
        tooltipText = `MIDI: ${selected.name}${selected.manufacturer !== 'Unknown' ? ` (${selected.manufacturer})` : ''}`;
    } else {
        label = 'No MIDI';
        tooltipText = 'No MIDI device connected';
    }

    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <StatusBarKey
                    onClick={() => openPreferencesSection({ section: 'midi' })}
                    aria-label={`${spokenDeviceName ?? label}. ${tooltipText}`}
                >
                    <span className="truncate tabular-nums">{label}</span>
                </StatusBarKey>
            </TooltipTrigger>
            <TooltipContent>{tooltipText}</TooltipContent>
        </Tooltip>
    );
};
