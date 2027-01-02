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
import { defaultTransportState, recordingStartStore, transportStore } from '#/modules/Transport/stores';
import { READABLE_WHEN_UNAVAILABLE_CLASS_NAME } from '#/utils/Styles/readableText';

import { type Track } from '../../../models/TrackViewTypes';
import { commitClapAuxReturnChoice, stoppedClapAuxReturnReason } from '../../../useCases/commitClapAuxReturnChoice';
import { listClapAuxReturnChoices } from '../../../useCases/listClapAuxReturnChoices';
import { MixerMicroReadout } from '../../components/Mixer/MixerMicroReadout';

type Choice = Awaited<ReturnType<typeof listClapAuxReturnChoices>>[number];

function outputMenuItems(choices: Choice[] | null, select: (choice: Choice) => void) {
    if (choices === null) {
        return (
            <DropdownMenuItem disabled className={READABLE_WHEN_UNAVAILABLE_CLASS_NAME}>
                Reading loaded outputs…
            </DropdownMenuItem>
        );
    }
    if (choices.length === 0) {
        return (
            <DropdownMenuItem disabled className={READABLE_WHEN_UNAVAILABLE_CLASS_NAME}>
                No loaded CLAP auxiliary outputs
            </DropdownMenuItem>
        );
    }
    return choices.map((choice) => (
        <DropdownMenuItem key={choice.key} disabled={choice.reason !== null} onSelect={() => select(choice)}>
            {/* One flex item, so that the space before the dot is kept. It stays outside the reason's span, whose
                ends an accessible name trims. */}
            <span>
                {choice.label}
                {choice.reason && (
                    <>
                        {' '}
                        <span className={READABLE_WHEN_UNAVAILABLE_CLASS_NAME}>· {choice.reason}</span>
                    </>
                )}
            </span>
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
    if (witness) {
        return null;
    }
    return 'portName' in selected
        ? 'Select an output on the currently loaded VST3 instrument.'
        : 'Select an output on the currently loaded CLAP instrument.';
}

type NativeReturn = ReturnType<typeof readNativeClapAuxReturnStatus>;
type OutputWitness = ReturnType<typeof readClapAuxReturnWitness>;
type LiveError = { native: NativeReturn; reason: string };

function selectedLiveReturn({
    route,
    native,
    witness,
    playing,
    recording,
}: {
    route: ClapAuxReturn | null;
    native: NativeReturn;
    witness: OutputWitness;
    playing: boolean;
    recording: boolean;
}) {
    if (
        !playing ||
        recording ||
        !route ||
        !native?.active ||
        !native.admission ||
        !witness ||
        native.witness !== witness
    ) {
        return undefined;
    }
    return clapAuxReturnKey(native.route) === clapAuxReturnKey(route) ? { route, native } : undefined;
}

function readBusInputStatus(
    displayed: ClapAuxReturn | null,
    witness: OutputWitness,
    native: NativeReturn,
    errors: { live: LiveError | null; stopped: string | null }
): string | null {
    if (native?.disconnectState) {
        return native.reason;
    }
    if (errors.live && errors.live.native === native) {
        return errors.live.reason;
    }
    return errors.stopped ?? readSelectedReturnStatus(displayed, witness, native);
}

function BusInputMenu({
    busName,
    inputLabel,
    disconnectLabel,
    hasReturn,
    canDisconnectWhilePlaying,
    stopped,
    choices,
    statusId,
    onOpenChange,
    onSelect,
}: {
    busName: string;
    inputLabel: string;
    disconnectLabel: string;
    hasReturn: boolean;
    canDisconnectWhilePlaying: boolean;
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
                        <DropdownMenuItem
                            onSelect={() => onSelect(null)}
                            disabled={!hasReturn}
                            // Unavailable here, "Default" is the input the bus is on.
                            className={hasReturn ? undefined : READABLE_WHEN_UNAVAILABLE_CLASS_NAME}
                        >
                            {hasReturn ? disconnectLabel : 'Default'}
                        </DropdownMenuItem>
                        {outputMenuItems(choices, onSelect)}
                    </>
                ) : (
                    <>
                        {canDisconnectWhilePlaying && (
                            <DropdownMenuItem onSelect={() => onSelect(null)}>{disconnectLabel}</DropdownMenuItem>
                        )}
                        <DropdownMenuItem disabled className={READABLE_WHEN_UNAVAILABLE_CLASS_NAME}>
                            {canDisconnectWhilePlaying
                                ? 'Stop playback to select a different Bus input.'
                                : stoppedClapAuxReturnReason}
                        </DropdownMenuItem>
                    </>
                )}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

function BusInputStatus({ id, status }: { id: string; status: string | null }) {
    if (!status) {
        return null;
    }
    return (
        <p id={id} role="status" className="px-0.5 text-[9px] text-muted-foreground">
            {status}
        </p>
    );
}

function formatBusInputLabels(
    displayed: ClapAuxReturn | null,
    selected: ClapAuxReturn | null,
    witness: OutputWitness
): { inputLabel: string; disconnectLabel: string } {
    let inputLabel = 'Default';
    if (displayed) {
        inputLabel = witness?.name ?? ('portName' in displayed ? displayed.portName : 'CLAP return');
    }
    const disconnectLabel =
        selected && 'portName' in selected ? 'Disconnect VST3 return' : 'Disconnect CLAP return';
    return { inputLabel, disconnectLabel };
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
    const recordingTransition = useStore(recordingStartStore, false);
    const recording = transport.isRecording || recordingTransition;
    const statusId = useId();
    const [choices, setChoices] = useState<Choice[] | null>(null);
    const [selectionError, setSelectionError] = useState<string | null>(null);
    const [liveError, setLiveError] = useState<LiveError | null>(null);
    const selected = readClapAuxReturn(busId, routesByBusId);
    const displayed = native?.disconnectState === 'saving' ? native.route : selected;
    const witness = displayed ? readClapAuxReturnWitness(displayed, witnesses) : undefined;
    const stopped = !transport.isPlaying && !recording;
    const liveSelection = selectedLiveReturn({
        route: selected,
        native,
        witness,
        playing: transport.isPlaying && !transport.punchInEnabled,
        recording,
    });
    const status = readBusInputStatus(displayed, witness, native, { live: liveError, stopped: selectionError });

    function select(choice: Choice | null): void {
        setSelectionError(null);
        setLiveError(null);
        const report = (reason: string | null): void => {
            if (choice === null && liveSelection) {
                setLiveError(reason ? { native: liveSelection.native, reason } : null);
            } else {
                setSelectionError(reason);
            }
        };
        void commitClapAuxReturnChoice(choice, busId, liveSelection).then(report, (error: unknown) => {
            report(error instanceof Error ? error.message : 'The Bus input could not be changed.');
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

    const { inputLabel, disconnectLabel } = formatBusInputLabels(displayed, selected, witness);
    return (
        <>
            <MixerMicroReadout
                label="In"
                endSlot={
                    <BusInputMenu
                        busName={busName}
                        inputLabel={inputLabel}
                        disconnectLabel={disconnectLabel}
                        hasReturn={selected !== null}
                        canDisconnectWhilePlaying={liveSelection !== undefined}
                        stopped={stopped}
                        choices={choices}
                        statusId={status ? statusId : undefined}
                        onOpenChange={handleMenuOpen}
                        onSelect={select}
                    />
                }
            />
            <BusInputStatus id={statusId} status={status} />
        </>
    );
}
