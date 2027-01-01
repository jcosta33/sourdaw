import { type ReactElement, useEffect, useRef } from 'react';

import { RefreshCw } from 'lucide-react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawSettingRow } from '#/components/daw/DawSettingRow';
import { Button } from '#/components/ui/button';
import { useStore } from '#/infra/store/useStore';
import { webMidiStore } from '#/modules/MIDI/stores';
import { initWebMidi, selectMidiInput } from '#/modules/MIDI/useCases';

const defaultWebMidiState = {
    isSupported: false,
    inputs: [],
    selectedInputId: null,
    enumerationError: null,
    accessDenied: false,
    enumerationCompleted: false,
};

const CONNECTED_STATUS = { text: 'Connected', tone: 'success' } as const;

type MidiInputOption = {
    id: string;
    name: string;
    manufacturer: string;
};

type MidiStateFlags = {
    listingFailed: boolean;
    accessDenied: boolean;
    enumerationCompleted: boolean;
};

function resolveEmptyOptionLabel({ listingFailed, accessDenied, enumerationCompleted }: MidiStateFlags): string {
    if (listingFailed && accessDenied) {
        return 'MIDI access not allowed';
    }
    if (listingFailed) {
        return "Couldn't list MIDI devices";
    }
    if (enumerationCompleted) {
        return 'No MIDI devices found';
    }
    return 'Detecting devices...';
}

function resolveMidiCaption({
    listingFailed,
    accessDenied,
    enumerationCompleted,
    hasInputs,
}: MidiStateFlags & { hasInputs: boolean }): ReactElement | string | undefined {
    if (listingFailed && accessDenied) {
        return (
            <span className="text-state-danger">
                MIDI access was not allowed for this site. Allow MIDI in the site settings control in the address bar,
                then reload the page.
            </span>
        );
    }
    if (listingFailed) {
        return <span className="text-state-danger">Couldn&apos;t list MIDI devices. Refresh to try again.</span>;
    }
    if (!enumerationCompleted && !hasInputs) {
        return 'Detecting MIDI devices...';
    }
    return undefined;
}

function formatInputLabel(input: MidiInputOption): string {
    if (input.manufacturer === 'Unknown') {
        return input.name;
    }
    return `${input.name} (${input.manufacturer})`;
}

const MidiInputOptions = ({
    inputs,
    emptyLabel,
}: {
    inputs: readonly MidiInputOption[];
    emptyLabel: string;
}): ReactElement => {
    if (inputs.length === 0) {
        return <option value="">{emptyLabel}</option>;
    }
    return (
        <>
            <option value="">Select a device...</option>
            {inputs.map((input) => (
                <option key={input.id} value={input.id}>
                    {formatInputLabel(input)}
                </option>
            ))}
        </>
    );
};

function useInitWebMidiOnMount(isSupported: boolean, enumerationError: string | null): void {
    const attemptedInitialisation = useRef(false);

    useEffect(() => {
        if (!isSupported || attemptedInitialisation.current) {
            return;
        }
        attemptedInitialisation.current = true;
        if (typeof enumerationError === 'string') {
            return;
        }
        void initWebMidi();
    }, [isSupported, enumerationError]);
}

export const MidiDevicePicker = (): ReactElement => {
    const state = useStore(webMidiStore, defaultWebMidiState);
    useInitWebMidiOnMount(state.isSupported, state.enumerationError);

    if (!state.isSupported) {
        return (
            <DawSettingRow label="MIDI Input">
                <span className="text-xs leading-[26px] text-choice-idle">MIDI not supported in this browser</span>
            </DawSettingRow>
        );
    }

    const handleRefresh = (): void => {
        void initWebMidi();
    };

    const handleChange = (deviceId: string): void => {
        if (deviceId) {
            selectMidiInput(deviceId);
        }
    };

    const listingFailed = typeof state.enumerationError === 'string';
    const accessDenied = state.accessDenied === true;
    const enumerationCompleted = Boolean(state.enumerationCompleted);
    const emptyInputsOptionLabel = resolveEmptyOptionLabel({ listingFailed, accessDenied, enumerationCompleted });
    const caption = resolveMidiCaption({
        listingFailed,
        accessDenied,
        enumerationCompleted,
        hasInputs: state.inputs.length > 0,
    });
    const isConnected =
        state.selectedInputId !== null && state.inputs.some((input) => input.id === state.selectedInputId);

    return (
        <DawSettingRow label="MIDI Input" caption={caption}>
            <DawCompactSelect
                value={state.selectedInputId ?? ''}
                onChange={(event) => handleChange(event.target.value)}
                tone="inset"
                size="slot"
                className="min-w-0 flex-1"
                aria-label="MIDI input device"
                disabled={state.inputs.length === 0}
                inlineStatus={isConnected ? CONNECTED_STATUS : undefined}
            >
                <MidiInputOptions inputs={state.inputs} emptyLabel={emptyInputsOptionLabel} />
            </DawCompactSelect>
            <Button
                type="button"
                variant="default"
                size="icon-sm"
                onClick={handleRefresh}
                aria-label="Refresh MIDI devices"
                title="Re-enumerate MIDI devices"
            >
                <RefreshCw className="size-3.5" />
            </Button>
        </DawSettingRow>
    );
};
