import { Fragment, type ReactElement, type RefObject, useLayoutEffect, useRef, useState } from 'react';

import { StatusAnnouncement } from '#/components/daw/StatusAnnouncement';
import { type timeSignatureMapStore, type transportStore } from '#/modules/Transport/stores';
import { createMusicalPositionProjector } from '#/modules/Transport/useCases';
import { isMacPlatform } from '#/utils/platformCapabilities';
import { focusWithoutTabStop } from '#/utils/UI/focusWithoutTabStop';
import { keepFocusOnPress, releaseHeaderFocus } from '#/utils/UI/keepFocusOnPress';
import { useAnnouncement } from '#/utils/UI/useAnnouncement';

import { type Marker } from '../../models/Marker';
import { setScrollX } from '../../stores/timelineViewStore';

import {
    addMarkerAt,
    describeMarkerPosition,
    moveMarkerFlag,
    readMarkerBeat,
    removeMarkerFlag,
    renameMarkerFlag,
    setMarkerFlagColor,
} from './markerFlagActions';
import { getMarkerFlagKeyIntent } from './markerFlagKeyboard';
import { RULER_CLOTH_WIDTH, RULER_POLE_WIDTH, sortMarkersByBeat } from './rulerFlagLayout';
import { RulerMarkerFlag } from './RulerMarkerFlag';
import { RulerMarkerMenu } from './RulerMarkerMenu';
import { RulerMarkerNameField } from './RulerMarkerNameField';
import { type RulerMarkerFlagsModel } from './useRulerMarkerFlags';

/** Room left beside a flag scrolled into view. */
const REVEAL_MARGIN_PX = 24;
const FLAG_REACH_PX = RULER_POLE_WIDTH + RULER_CLOTH_WIDTH;
/** The width the name field's `w-36` gives it. */
const NAME_FIELD_WIDTH = 144;

type RulerMarkerFlagsProps = {
    /** How far below the ruler's top the flags' own layout starts; their poles still reach its foot. */
    top: number;
    model: RulerMarkerFlagsModel;
    surfaceRef: RefObject<HTMLDivElement | null>;
    pixelsPerBeat: number;
    scrollX: number;
    transport: typeof transportStore.value;
    meterMap: typeof timeSignatureMapStore.value;
    /** A press on a flag turned into its menu, so whatever the ruler armed from the same press is off. */
    onPressTakenByMenu: () => void;
};

export const RulerMarkerFlags = ({
    top,
    model,
    surfaceRef,
    pixelsPerBeat,
    scrollX,
    transport,
    meterMap,
    onPressTakenByMenu,
}: RulerMarkerFlagsProps): ReactElement => {
    const { markers, flags, tabStopId, viewWidth, drag, longPress, editingId, menu } = model;
    const { announcement, announce } = useAnnouncement();
    const [focusRequest, setFocusRequest] = useState<{ markerId: string } | null>(null);
    const handledFocusRef = useRef<{ markerId: string } | null>(null);
    const buttonsRef = useRef(new Map<string, HTMLButtonElement>());
    /** The beat each marker is headed for, and how many keyboard moves have yet to settle. */
    const pendingMovesRef = useRef(new Map<string, { beat: number; count: number }>());

    // A requested flag may only be laid out by the render the request causes.
    useLayoutEffect(() => {
        if (!focusRequest || handledFocusRef.current === focusRequest) {
            return;
        }
        const button = buttonsRef.current.get(focusRequest.markerId);
        if (button) {
            handledFocusRef.current = focusRequest;
            button.focus({ preventScroll: true });
        }
    });

    const project = createMusicalPositionProjector({
        transport,
        tempoMap: null,
        timeSignatureMap: meterMap,
    });

    const reveal = (beat: number): void => {
        const contentX = beat * pixelsPerBeat;
        const poleX = contentX - scrollX;
        if (poleX < 0) {
            setScrollX(contentX - REVEAL_MARGIN_PX);
        } else if (poleX + FLAG_REACH_PX > viewWidth) {
            setScrollX(contentX + FLAG_REACH_PX + REVEAL_MARGIN_PX - viewWidth);
        }
    };

    const focusFlag = (marker: Marker): void => {
        reveal(marker.beat);
        model.setActiveId(marker.id);
        setFocusRequest({ markerId: marker.id });
    };

    const openFlagMenu = (markerId: string, x: number, y: number, fromKeyboard: boolean): void => {
        // A long press sends no mouse down, and the menu must not come back to an item.
        if (!fromKeyboard) {
            releaseHeaderFocus();
        }
        model.setActiveId(markerId);
        model.setMenu({ kind: 'marker', x, y, markerId, fromKeyboard });
    };

    const moveByBeat = async (marker: Marker, step: -1 | 1): Promise<void> => {
        // Counted from where the moves still pending will leave it, else from where it stands now.
        const pending = pendingMovesRef.current.get(marker.id);
        const from = pending?.beat ?? readMarkerBeat(marker.id);
        if (from === null) {
            return;
        }
        const beat = Math.max(0, from + step);
        if (beat === from) {
            return;
        }
        pendingMovesRef.current.set(marker.id, { beat, count: (pending?.count ?? 0) + 1 });

        const moved = await moveMarkerFlag(marker.id, beat);

        const stillPending = pendingMovesRef.current.get(marker.id);
        if (stillPending) {
            stillPending.count -= 1;
            if (stillPending.count === 0) {
                pendingMovesRef.current.delete(marker.id);
            }
        }
        if (!moved) {
            return;
        }
        focusFlag({ ...marker, beat });
        const position = describeMarkerPosition(beat, createMusicalPositionProjector());
        announce(`${marker.name} moved to ${position}`);
    };

    const deleteMarker = async (markerId: string, moveFocus: boolean): Promise<void> => {
        const ordered = sortMarkersByBeat(markers);
        const index = ordered.findIndex((marker) => marker.id === markerId);
        const marker = ordered[index];
        if (!marker || !(await removeMarkerFlag(markerId))) {
            return;
        }
        announce(`${marker.name} deleted`);
        if (!moveFocus) {
            return;
        }
        const neighbour = ordered[index + 1] ?? ordered[index - 1];
        if (neighbour) {
            focusFlag(neighbour);
            return;
        }
        focusWithoutTabStop(surfaceRef.current);
    };

    const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, marker: Marker): void => {
        const intent = getMarkerFlagKeyIntent(event);
        if (!intent) {
            return;
        }
        // Claims the key, so Enter does not also stop the transport nor Delete remove the selected clips.
        event.preventDefault();

        if (intent.type === 'focus') {
            const ordered = sortMarkersByBeat(markers);
            const index = ordered.findIndex((candidate) => candidate.id === marker.id);
            const targets = {
                previous: ordered[index - 1],
                next: ordered[index + 1],
                first: ordered[0],
                last: ordered.at(-1),
            };
            const target = targets[intent.to];
            if (target) {
                focusFlag(target);
            }
            return;
        }
        if (intent.type === 'move') {
            void moveByBeat(marker, intent.step);
            return;
        }
        if (intent.type === 'rename') {
            model.startRename(marker.id, true);
            return;
        }
        if (intent.type === 'delete') {
            // A held key must not work through the whole row of markers.
            if (!event.repeat) {
                void deleteMarker(marker.id, true);
            }
            return;
        }
        const rect = event.currentTarget.getBoundingClientRect();
        openFlagMenu(marker.id, rect.left, rect.bottom, true);
    };

    const finishRename = (marker: Marker, name: string | null, returnFocus: boolean): void => {
        if (name !== null) {
            renameMarkerFlag(marker.id, name);
        }
        model.endRename();
        if (returnFocus && model.isNamedFromKeyboard) {
            focusFlag(marker);
        }
    };

    return (
        <>
            {markers.length > 0 ? (
                // Clip, not hidden: focusing a flag out of view must not scroll the ruler under its canvas.
                <div
                    role="group"
                    aria-label="Timeline markers"
                    className="pointer-events-none absolute inset-0 overflow-clip"
                    style={{ top }}
                >
                    {flags.map((flag) => {
                        const marker = markers.find((candidate) => candidate.id === flag.id);
                        if (!marker) {
                            return null;
                        }
                        const isNaming = editingId === flag.id;

                        return (
                            <Fragment key={flag.id}>
                                <RulerMarkerFlag
                                    flag={flag}
                                    ref={(button) => {
                                        if (!button) {
                                            return undefined;
                                        }
                                        buttonsRef.current.set(flag.id, button);
                                        return () => {
                                            buttonsRef.current.delete(flag.id);
                                        };
                                    }}
                                    tabIndex={flag.id === tabStopId ? 0 : -1}
                                    aria-label={`${marker.name}, ${describeMarkerPosition(flag.beat, project)}`}
                                    onFocus={() => {
                                        model.setActiveId(flag.id);
                                        const isOutOfView = flag.poleX + FLAG_REACH_PX < 0 || flag.poleX > viewWidth;
                                        if (isOutOfView) {
                                            reveal(marker.beat);
                                        }
                                    }}
                                    onPointerDown={(event) => {
                                        event.stopPropagation();
                                        longPress.start(event, ({ clientX, clientY }) => {
                                            drag.cancel();
                                            onPressTakenByMenu();
                                            openFlagMenu(marker.id, clientX, clientY, false);
                                        });
                                    }}
                                    onMouseDown={(event) => {
                                        if (longPress.swallowEmulatedPress(event)) {
                                            return;
                                        }
                                        const isSecondary = event.button !== 0 || (event.ctrlKey && isMacPlatform());
                                        keepFocusOnPress(event);
                                        // A press takes no focus, but Tab lands on the pressed flag later.
                                        model.setActiveId(flag.id);
                                        // With Shift it is the ruler's: a loop is drawn from beats markers stand on.
                                        if (event.shiftKey && !isSecondary) {
                                            return;
                                        }
                                        // Any other press on a flag is never a seek, a scrub or a loop.
                                        event.stopPropagation();
                                        if (isSecondary || isNaming) {
                                            return;
                                        }
                                        drag.start(event.clientX, marker);
                                    }}
                                    onDoubleClick={(event) => {
                                        event.stopPropagation();
                                        if (!event.shiftKey && !longPress.hasFired()) {
                                            model.startRename(marker.id, false);
                                        }
                                    }}
                                    onContextMenu={(event) => {
                                        event.preventDefault();
                                        event.stopPropagation();
                                        // A pen or finger still being held arms a drag too; its menu wins over it.
                                        if (drag.isDragging() && !longPress.isWaiting()) {
                                            return;
                                        }
                                        longPress.settle();
                                        drag.cancel();
                                        onPressTakenByMenu();
                                        openFlagMenu(marker.id, event.clientX, event.clientY, false);
                                    }}
                                    onKeyDown={(event) => handleKeyDown(event, marker)}
                                />
                                {isNaming ? (
                                    <RulerMarkerNameField
                                        name={marker.name}
                                        left={Math.max(
                                            0,
                                            Math.min(flag.poleX + FLAG_REACH_PX, viewWidth - NAME_FIELD_WIDTH)
                                        )}
                                        onDone={(name, returnFocus) => finishRename(marker, name, returnFocus)}
                                    />
                                ) : null}
                            </Fragment>
                        );
                    })}
                </div>
            ) : null}
            <StatusAnnouncement announcement={announcement} />
            {menu ? (
                <RulerMarkerMenu
                    menu={menu}
                    markerColor={
                        menu.kind === 'marker'
                            ? markers.find((marker) => marker.id === menu.markerId)?.color
                            : undefined
                    }
                    onClose={() => model.setMenu(null)}
                    onAdd={addMarkerAt}
                    onRename={model.startRename}
                    onColor={setMarkerFlagColor}
                    onDelete={(markerId, fromKeyboard) => void deleteMarker(markerId, fromKeyboard)}
                />
            ) : null}
        </>
    );
};
