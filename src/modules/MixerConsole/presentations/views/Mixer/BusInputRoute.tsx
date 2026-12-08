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
import { nativeClapAuxReturnStatusStore } from '#/modules/AudioEngine/stores';
import { clapAuxReturnStore, clapAuxReturnWitnessStore, readClapAuxReturnWitness } from '#/modules/Routing/stores';
import { transportStore } from '#/modules/Transport/stores';

import { type Track } from '../../../models/TrackViewTypes';
import { commitClapAuxReturnChoice, stoppedClapAuxReturnReason } from '../../../useCases/commitClapAuxReturnChoice';
import { listClapAuxReturnChoices } from '../../../useCases/listClapAuxReturnChoices';
import { MixerMicroReadout } from '../../components/Mixer/MixerMicroReadout';

type Choice = Awaited<ReturnType<typeof listClapAuxReturnChoices>>[number];

export function BusInputRoute({
    busId,
    busName,
    tracks,
}: {
    busId: string;
    busName: string;
    tracks: readonly Track[];
}) {
    const requested = useStore(clapAuxReturnStore)?.route;
    const native = useStore(nativeClapAuxReturnStatusStore);
    const witnesses = useStore(clapAuxReturnWitnessStore);
    const transport = useStore(transportStore);
    const statusId = useId();
    const [choices, setChoices] = useState<Choice[] | null>(null);
    const [error, setError] = useState<string | null>(null);
    const selected = requested?.busId === busId ? requested : null;
    const witness = selected ? readClapAuxReturnWitness(selected, witnesses) : undefined;
    const stopped = !transport?.isPlaying && !transport?.isRecording;
    const nativeReason =
        native?.route === selected && native?.layoutWitness === witness?.layoutWitness ? native?.reason : null;
    const status =
        error ??
        nativeReason ??
        (selected && !witness ? 'Select an output on the currently loaded CLAP instrument.' : null);

    const select = async (choice: Choice | null) => {
        try {
            setError(await commitClapAuxReturnChoice(choice, busId));
        } catch (failure) {
            setError(failure instanceof Error ? failure.message : 'The Bus input could not be changed.');
        }
    };

    return (
        <>
            <MixerMicroReadout
                label="In"
                endSlot={
                    <DropdownMenu
                        modal={false}
                        onOpenChange={(open) => {
                            if (open && stopped) {
                                setChoices(null);
                                void listClapAuxReturnChoices(tracks, busId).then(setChoices, () => {
                                    setChoices([]);
                                    setError('The loaded CLAP outputs could not be read.');
                                });
                            }
                        }}
                    >
                        <DropdownMenuTrigger asChild>
                            <Button
                                variant="ghost"
                                size="xs"
                                className="flex h-5 max-w-16 items-center gap-0.5 truncate px-1 text-[10px]"
                                aria-label={busName + ' input routing'}
                                aria-describedby={status ? statusId : undefined}
                            >
                                <span className="truncate">
                                    {selected ? (witness?.name ?? 'CLAP return') : 'Default'}
                                </span>
                                <ChevronDown className="size-2 shrink-0 text-muted-foreground" aria-hidden="true" />
                            </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent aria-label={busName + ' input routing'} align="end">
                            {stopped ? (
                                <>
                                    <DropdownMenuItem onSelect={() => void select(null)} disabled={!selected}>
                                        {selected ? 'Disconnect CLAP return' : 'Default'}
                                    </DropdownMenuItem>
                                    {choices === null ? (
                                        <DropdownMenuItem disabled>Reading loaded outputs…</DropdownMenuItem>
                                    ) : choices.length === 0 ? (
                                        <DropdownMenuItem disabled>No loaded CLAP auxiliary outputs</DropdownMenuItem>
                                    ) : (
                                        choices.map((choice) => (
                                            <DropdownMenuItem
                                                key={choice.key}
                                                disabled={choice.reason !== null}
                                                onSelect={() => void select(choice)}
                                            >
                                                {choice.label}
                                                {choice.reason ? ' · ' + choice.reason : ''}
                                            </DropdownMenuItem>
                                        ))
                                    )}
                                </>
                            ) : (
                                <DropdownMenuItem disabled>{stoppedClapAuxReturnReason}</DropdownMenuItem>
                            )}
                        </DropdownMenuContent>
                    </DropdownMenu>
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
