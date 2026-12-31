import { type ReactElement, type ReactNode } from 'react';

import { Plus } from 'lucide-react';

import { DawEmptyState } from '#/components/daw/DawEmptyState';
import { Button } from '#/components/ui/button';
import {
    commitSendEdit,
    compileSendLevelAction,
    getTrackById,
    listSendDestinations,
    nextDefaultTrackName,
} from '#/modules/Arrangement/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { cn } from '#/utils/Styles/cn';

import { type Track } from '../../../models/TrackViewTypes';
import { useTracks } from '../../hooks/useTracks';

import { AddSendMenu } from './AddSendMenu';
import { claimRemoveKey } from './claimRemoveKey';
import { SendRow } from './SendRow';
import { awaitCreatedBus, stopAwaitingCreatedBus, useSendRowFocus } from './useSendRowFocus';

type SendsEditorProps = {
    track: Track;
};

type FedSend = { key: string; bus: Track; send: Track['sends'][number] };

function sendRowKey(trackId: string, busId: string): string {
    return `${trackId}:${busId}`;
}

/** Splits the destinations into the sends the track has and the buses it could still feed. */
function splitDestinations(track: Track, destinations: readonly Track[]): { fed: FedSend[]; unfed: Track[] } {
    const fed: FedSend[] = [];
    const unfed: Track[] = [];
    for (const bus of destinations) {
        const send = track.sends.find((state) => state.busId === bus.id);
        if (send) {
            fed.push({ key: sendRowKey(track.id, bus.id), bus, send });
        } else {
            unfed.push(bus);
        }
    }
    return { fed, unfed };
}

type SendsHeadingProps = {
    feedsNoOtherBus: boolean;
    addKey: ReactNode;
};

/**
 * The add key sits beside the heading, or beside the line saying a bus feeds
 * nothing. It only changes grid row, so it keeps its focus and open menu.
 */
const SendsHeading = ({ feedsNoOtherBus, addKey }: SendsHeadingProps): ReactElement => (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
        <h2 className="col-start-1 row-start-1 text-xs leading-4 text-text-secondary">Sends</h2>
        {feedsNoOtherBus ? (
            <p className="col-start-1 row-start-2 truncate text-xs leading-4 text-text-tertiary">Feeds no other bus</p>
        ) : null}
        <div className={cn('col-start-2 -my-[5px]', feedsNoOtherBus ? 'row-start-2' : 'row-start-1')}>{addKey}</div>
    </div>
);

function getEmptySendState(trackId: string, tracks: readonly Track[]): { title: string; description: string } {
    const hasBusTrack = tracks.some((candidate) => candidate.kind === 'bus');
    if (!hasBusTrack) {
        return {
            title: 'No bus tracks yet',
            description: 'Create a bus to start sharing signal between tracks.',
        };
    }

    const hasOtherBusTrack = tracks.some((candidate) => candidate.kind === 'bus' && candidate.id !== trackId);
    if (!hasOtherBusTrack) {
        return {
            title: 'No other bus tracks',
            description: 'Create another bus to send signal from this bus.',
        };
    }

    return {
        title: 'No available send destinations',
        description: 'Existing buses would create a routing loop. Create a new bus to add a send.',
    };
}

const CreateBusKey = ({ onCreateBus }: { onCreateBus: (byKeyboard: boolean) => void }): ReactElement => (
    <Button variant="default" size="xs" onClick={(event) => onCreateBus(event.detail === 0)} onKeyDown={claimRemoveKey}>
        <Plus className="size-3 mr-1" />
        Create Bus
    </Button>
);

export const SendsEditor = ({ track }: SendsEditorProps): ReactElement => {
    const { tracks: allTracks } = useTracks();
    const destinations = listSendDestinations(track.id, allTracks);
    const { fed, unfed } = splitDestinations(track, destinations);
    const { addKeyRef, rowsRef, awaitRow, stopAwaitingRow, noteFocusedRow, handleMenuCloseAutoFocus } = useSendRowFocus(
        track.id,
        fed.map((row) => row.key)
    );
    const outputsToBus = allTracks.some((candidate) => candidate.id === track.outputId && candidate.kind === 'bus');
    const feedsNoOtherBus = track.kind === 'bus' && !outputsToBus && destinations.length > 0 && fed.length === 0;

    // The registered bus-creation action, not the bare addTrack use case, so the
    // bus enters undo history (#4618) — the same gesture the empty-timeline
    // menu's Add Bus Track takes. The id is chosen here so the new bus's own
    // section can be told apart when it appears.
    const createBus = (byKeyboard: boolean): void => {
        const busId = `bus-${crypto.randomUUID()}`;
        // A pointer must not leave focus on a key, where Space presses it instead of reaching transport.
        if (byKeyboard) {
            awaitCreatedBus(busId);
        }
        void executeUserAppAction({
            type: 'createBus',
            payload: { busId, name: nextDefaultTrackName('bus', allTracks) },
        }).finally(() => {
            // A refused bus never appears.
            if (!getTrackById(busId)) {
                stopAwaitingCreatedBus(busId);
            }
        });
    };

    // A chosen send starts silent, so choosing a bus changes nothing that is heard.
    const addSend = (busId: string): void => {
        const rowKey = sendRowKey(track.id, busId);
        awaitRow(rowKey);
        void commitSendEdit(compileSendLevelAction(track.id, busId, 0, undefined)).finally(() => {
            // A refused add leaves no send, so no row is coming.
            if (!getTrackById(track.id)?.sends.some((send) => send.busId === busId)) {
                stopAwaitingRow(rowKey);
            }
        });
    };

    return (
        <div className="flex flex-col gap-3">
            <SendsHeading
                feedsNoOtherBus={feedsNoOtherBus}
                addKey={
                    <AddSendMenu
                        ref={addKeyRef}
                        buses={unfed}
                        onOpen={() => awaitRow(null)}
                        onAddSend={addSend}
                        onLeave={() => awaitRow(null)}
                        onCreateBus={createBus}
                        onCloseAutoFocus={handleMenuCloseAutoFocus}
                    />
                }
            />
            {fed.length > 0 ? (
                <div ref={rowsRef} className="flex flex-col gap-3">
                    {fed.map((row) => (
                        <SendRow
                            key={row.key}
                            rowKey={row.key}
                            trackId={track.id}
                            bus={row.bus}
                            send={row.send}
                            onFocusChange={noteFocusedRow}
                        />
                    ))}
                </div>
            ) : null}
            {destinations.length === 0 ? (
                <DawEmptyState
                    compact
                    plain
                    {...getEmptySendState(track.id, allTracks)}
                    action={<CreateBusKey onCreateBus={createBus} />}
                />
            ) : null}
        </div>
    );
};
