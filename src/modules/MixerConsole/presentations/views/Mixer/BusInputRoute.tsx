import { useId, useState } from 'react';

import { ChevronDown } from 'lucide-react';

import { Button } from '#/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from '#/components/ui/dropdown-menu';
import { useStore } from '#/infra/store/useStore';
import { nativeClapAuxReturnStatusStore, readNativeClapAuxReturnStatus } from '#/modules/AudioEngine/stores';
import { type ClapAuxReturn } from '#/modules/Routing/events';
import {
    clapAuxReturnKey,
    clapAuxReturnStore,
    clapAuxReturnWitnessStore,
    readClapAuxReturn,
    readClapAuxReturnWitness,
} from '#/modules/Routing/stores';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';

import { type Track } from '../../../models/TrackViewTypes';
import { commitClapAuxReturnChoice, stoppedClapAuxReturnReason } from '../../../useCases/commitClapAuxReturnChoice';
import { listClapAuxReturnChoices } from '../../../useCases/listClapAuxReturnChoices';
import { MixerMicroReadout } from '../../components/Mixer/MixerMicroReadout';

type Choice = Awaited<ReturnType<typeof listClapAuxReturnChoices>>[number];

function outputMenuItems(choices: Choice[] | null, select: (choice: Choice) => void) {
    if (choices === null) {
        return <DropdownMenuItem disabled>Reading loaded outputs…</DropdownMenuItem>;
    }
    if (choices.length === 0) {
        return <DropdownMenuItem disabled>No loaded CLAP auxiliary outputs</DropdownMenuItem>;
    }
    return choices.map((choice) => (
        <DropdownMenuItem key={choice.key} disabled={choice.reason !== null} onSelect={() => select(choice)}>
            {choice.label}
            {choice.reason && ` · ${choice.reason}`}
        </DropdownMenuItem>
    ));
}

function readSelectedReturnStatus(
    selected: ClapAuxReturn | null,
    witness: ReturnType<typeof readClapAuxReturnWitness>,
    native: ReturnType<typeof readNativeClapAuxReturnStatus>
): string | null {
    if (!selected) {
        return null;
    }
    if (native?.reason && clapAuxReturnKey(native.route) === clapAuxReturnKey(selected) && native.witness === witness) {
        return native.reason;
    }
    return witness ? null : 'Select an output on the currently loaded CLAP instrument.';
}

function BusInputMenu({
    busName,
    inputLabel,
    hasReturn,
    stopped,
    choices,
    statusId,
    onOpenChange,
    onSelect,
}: {
    busName: string;
    inputLabel: string;
    hasReturn: boolean;
    stopped: boolean;
    choices: Choice[] | null;
    statusId?: string;
    onOpenChange: (open: boolean) => void;
    onSelect: (choice: Choice | null) => void;
}) {
    const inputAriaLabel = `${busName} input routing`;
    return (
        <DropdownMenu modal={false} onOpenChange={onOpenChange}>
            <DropdownMenuTrigger asChild>
                <Button
                    variant="ghost"
                    size="xs"
                    className="flex h-5 max-w-16 items-center gap-0.5 truncate px-1 text-[10px]"
                    aria-label={inputAriaLabel}
                    aria-describedby={statusId}
                >
                    <span className="truncate">{inputLabel}</span>
                    <ChevronDown className="size-2 shrink-0 text-muted-foreground" aria-hidden="true" />
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent aria-label={inputAriaLabel} align="end">
                {stopped ? (
                    <>
                        <DropdownMenuItem onSelect={() => onSelect(null)} disabled={!hasReturn}>
                            {hasReturn ? 'Disconnect CLAP return' : 'Default'}
                        </DropdownMenuItem>
                        {outputMenuItems(choices, onSelect)}
                    </>
                ) : (
                    <DropdownMenuItem disabled>{stoppedClapAuxReturnReason}</DropdownMenuItem>
                )}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

export function BusInputRoute({
    busId,
    busName,
    tracks,
}: {
    busId: string;
    busName: string;
    tracks: readonly Track[];
}) {
    const { routesByBusId } = useStore(clapAuxReturnStore);
    const native = readNativeClapAuxReturnStatus(busId, useStore(nativeClapAuxReturnStatusStore));
    const witnesses = useStore(clapAuxReturnWitnessStore);
    const transport = useStore(transportStore, defaultTransportState);
    const statusId = useId();
    const [choices, setChoices] = useState<Choice[] | null>(null);
    const [selectionError, setSelectionError] = useState<string | null>(null);
    const selected = readClapAuxReturn(busId, routesByBusId);
    const witness = selected ? readClapAuxReturnWitness(selected, witnesses) : undefined;
    const stopped = !transport.isPlaying && !transport.isRecording;
    const status = selectionError ?? readSelectedReturnStatus(selected, witness, native);

    function select(choice: Choice | null): void {
        void commitClapAuxReturnChoice(choice, busId).then(setSelectionError, (error: unknown) => {
            setSelectionError(error instanceof Error ? error.message : 'The Bus input could not be changed.');
        });
    }

    function handleMenuOpen(open: boolean): void {
        if (!open || !stopped) {
            return;
        }
        setChoices(null);
        void listClapAuxReturnChoices(tracks, busId).then(setChoices, () => {
            setChoices([]);
            setSelectionError('The loaded CLAP outputs could not be read.');
        });
    }

    const inputLabel = selected ? (witness?.name ?? 'CLAP return') : 'Default';
    return (
        <>
            <MixerMicroReadout
                label="In"
                endSlot={
                    <BusInputMenu
                        busName={busName}
                        inputLabel={inputLabel}
                        hasReturn={selected !== null}
                        stopped={stopped}
                        choices={choices}
                        statusId={status ? statusId : undefined}
                        onOpenChange={handleMenuOpen}
                        onSelect={select}
                    />
                }
            />
            {status ? (
                <p id={statusId} role="status" className="px-0.5 text-[9px] text-muted-foreground">
                    {status}
                </p>
            ) : null}
        </>
    );
}
