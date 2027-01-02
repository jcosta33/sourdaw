import { type CSSProperties, type ReactElement, type RefObject, useLayoutEffect, useRef } from 'react';

import { DawEmptyState } from '#/components/daw/DawEmptyState';
import { DawPanelSurface } from '#/components/daw/DawPanelSurface';
import { Row, Stack } from '#/components/layout';
import { useStore } from '#/infra/store/useStore';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { shortcutStore, type ShortcutStoreState } from '#/modules/CommandInterface/stores';
import { describeLoopStationPadKey } from '#/modules/CommandInterface/useCases';
import { transportStore } from '#/modules/Transport/stores';
import { defaultTransportState } from '#/modules/Transport/useCases';
import { parseCssColor } from '#/utils/UI/signalInk';

import { loopStationStore, type LoopSlot, type LoopStationState } from '../../stores/loopStationStore';
import { getLoopStationTracks } from '../../useCases/getLoopStationTracks';
import { type CaptureAvailability } from '../helpers/describeLoopSlotCell';

import { LoopSlotCell } from './LoopSlotCell';
import { LoopStationToolbar } from './LoopStationToolbar';
import { OrphanLoopSlots } from './OrphanLoopSlots';

const emptyLoopState: LoopStationState = {
    slots: [],
    sceneCount: 8,
    activeScene: 0,
    armed: false,
    syncToTransport: true,
    recordQuantization: 'bar',
    fixedLoopLengthBars: 0,
};

const noShortcuts: ShortcutStoreState = { definitions: [], customMappings: {} };

type ColumnTrack = {
    id: string;
    name: string;
    color: string;
    takesNewSlot: boolean;
    captureAvailability: CaptureAvailability;
};

function trackCaptureAvailability(track: { kind: string; armed?: boolean }): CaptureAvailability {
    if (track.kind !== 'audio') {
        return 'notAudio';
    }
    return track.armed ? 'ready' : 'unarmed';
}

type LoopStationColumnProps = {
    track: ColumnTrack;
    /** The column's place in the grid, which is the column a pad key reaches. */
    column: number;
    /** The bindings while the keys are armed, else null. */
    padShortcuts: ShortcutStoreState | null;
    rowCount: number;
    slots: LoopSlot[];
    numerator: number;
    beatsPerBar: number;
    discretePlayheadPosition: number;
    /** Set to the row that held focus when this column leaves the grid. */
    removedRowRef: RefObject<number | null>;
};

function trackColorStyle(color: string): CSSProperties & { '--track-color'?: string } {
    return parseCssColor(color) === null ? {} : { '--track-color': color };
}

/**
 * Places focus again when the column holding it leaves the grid: on the last column's cell in the same row,
 * else on the empty state. Never on a key, which the next Space would press.
 */
function useRemovedColumnFocus() {
    const panelRef = useRef<HTMLDivElement>(null);
    const emptyRef = useRef<HTMLDivElement>(null);
    const removedRowRef = useRef<number | null>(null);

    useLayoutEffect(() => {
        const row = removedRowRef.current;
        if (row === null) {
            return;
        }
        removedRowRef.current = null;
        const cells = panelRef.current?.querySelectorAll<HTMLElement>(`[data-row="${row}"]`) ?? [];
        (Array.from(cells).at(-1) ?? emptyRef.current)?.focus();
    });

    return { panelRef, emptyRef, removedRowRef };
}

/** The row of the cell in this column that holds focus, counting the menu its More key opens. */
function findFocusedRow(column: HTMLElement, trackId: string): number | null {
    const focused = document.activeElement;
    if (focused === null) {
        return null;
    }
    // The menu is drawn outside the column, so it names the track it belongs to.
    const menuTrack = focused.closest('[data-menu-track]')?.getAttribute('data-menu-track');
    if (menuTrack !== trackId && !column.contains(focused)) {
        return null;
    }
    return Number(focused.closest('[data-row]')?.getAttribute('data-row'));
}

function LoopStationColumn({
    track,
    column,
    padShortcuts,
    rowCount,
    slots,
    numerator,
    beatsPerBar,
    discretePlayheadPosition,
    removedRowRef,
}: LoopStationColumnProps): ReactElement {
    const columnRef = useRef<HTMLDivElement>(null);

    useLayoutEffect(() => {
        const element = columnRef.current;
        return () => {
            if (element === null) {
                return;
            }
            const row = findFocusedRow(element, track.id);
            if (row !== null) {
                removedRowRef.current = row;
            }
        };
    }, [track.id, removedRowRef]);

    return (
        <Stack
            ref={columnRef}
            className="loop-station-column min-w-0 flex-[1_0_226px]"
            style={trackColorStyle(track.color)}
        >
            <Row
                className="sticky top-0 z-10 h-[23px] shrink-0 gap-[7px] border-b border-border-hairline bg-surface-base pr-2 pb-[3px] pl-4"
                title={track.name}
            >
                <span aria-hidden="true" className="track-row-strip h-3 w-0.5 shrink-0" />
                <span className="truncate text-dense leading-4 text-text-name">{track.name}</span>
            </Row>
            {Array.from({ length: rowCount }, (_, row) => (
                <LoopSlotCell
                    key={row}
                    trackId={track.id}
                    trackName={track.name}
                    takesNewSlot={track.takesNewSlot}
                    captureAvailability={track.captureAvailability}
                    row={row}
                    slot={slots.find((slot) => slot.trackId === track.id && slot.row === row)}
                    padKey={padShortcuts && describeLoopStationPadKey({ shortcuts: padShortcuts, row, column })}
                    numerator={numerator}
                    beatsPerBar={beatsPerBar}
                    discretePlayheadPosition={discretePlayheadPosition}
                />
            ))}
        </Stack>
    );
}

function SlotNumberColumn({ rowCount }: { rowCount: number }): ReactElement {
    return (
        <Stack shrink={false} className="w-[26px]">
            <div className="sticky top-0 z-10 h-[23px] shrink-0 border-b border-border-hairline bg-surface-base" />
            {Array.from({ length: rowCount }, (_, row) => (
                <Row
                    justify="center"
                    shrink={false}
                    className="h-[67px] border-b border-border-hairline text-dense text-text-tertiary"
                    key={row}
                >
                    {row + 1}
                </Row>
            ))}
        </Stack>
    );
}

export const LoopStationPanel = (): ReactElement => {
    const loopState = useStore(loopStationStore, emptyLoopState);
    const trackState = useStore(trackStore, defaultTrackState);
    const transport = useStore(transportStore, defaultTransportState);
    const shortcuts = useStore(shortcutStore, noShortcuts);
    const padShortcuts = loopState.armed ? shortcuts : null;
    const tracks = getLoopStationTracks(trackState.tracks, loopState.slots).map((track) => ({
        id: track.id,
        name: track.name,
        color: track.color,
        takesNewSlot: track.kind === 'audio',
        captureAvailability: trackCaptureAvailability(track),
    }));
    const rowCount = Math.max(8, loopState.sceneCount);
    const beatsPerBar = transport.timeSignatureNumerator * (4 / transport.timeSignatureDenominator);
    const { panelRef, emptyRef, removedRowRef } = useRemovedColumnFocus();

    return (
        <DawPanelSurface ref={panelRef} role="region" aria-label="Loop station">
            <LoopStationToolbar
                syncToTransport={loopState.syncToTransport}
                armed={loopState.armed}
                fixedLoopLengthBars={loopState.fixedLoopLengthBars}
                isTicking={loopState.syncToTransport && transport.isPlaying}
                numerator={transport.timeSignatureNumerator}
                discretePlayheadPosition={transport.playheadPosition}
            />

            <p className="shrink-0 border-b border-border-hairline px-1.5 py-1 text-dense text-text-tertiary">
                Sync, Arm keys, length, feedback, and empty slots are not saved with the project and reset on reload.
                Recorded loops are saved.
            </p>

            <OrphanLoopSlots />

            {tracks.length > 0 ? (
                // The top padding is the sticky column heads' height, so scrolling to a focused key clears them.
                <div className="flex-1 scroll-pt-[23px] overflow-auto">
                    <Row align="stretch" role="grid" aria-label="Loop slots">
                        <SlotNumberColumn rowCount={rowCount} />
                        {tracks.map((track, column) => (
                            <LoopStationColumn
                                key={track.id}
                                track={track}
                                column={column}
                                padShortcuts={padShortcuts}
                                rowCount={rowCount}
                                slots={loopState.slots}
                                numerator={transport.timeSignatureNumerator}
                                beatsPerBar={beatsPerBar}
                                discretePlayheadPosition={transport.playheadPosition}
                                removedRowRef={removedRowRef}
                            />
                        ))}
                    </Row>
                </div>
            ) : (
                <Row justify="center" grow className="p-6">
                    <div
                        ref={emptyRef}
                        role="group"
                        aria-label="No tracks to loop"
                        tabIndex={-1}
                        className="max-w-sm focus-visible:outline-1 focus-visible:outline-ring"
                    >
                        <DawEmptyState plain title="No tracks to loop" />
                    </div>
                </Row>
            )}
        </DawPanelSurface>
    );
};
