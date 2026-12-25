import { type ReactElement, type RefObject } from 'react';

import { StatusAnnouncement } from '#/components/daw/StatusAnnouncement';
import { type timeSignatureMapStore, type transportStore } from '#/modules/Transport/stores';
import { createMusicalPositionProjector } from '#/modules/Transport/useCases';
import { releaseHeaderFocus } from '#/utils/UI/keepFocusOnPress';

import { addMarkerAt, describeMarkerPosition, setMarkerFlagColor } from './markerFlagActions';
import { RulerFlagItem } from './RulerFlagItem';
import { RulerMarkerMenu } from './RulerMarkerMenu';
import { useMarkerFlagKeyboard } from './useMarkerFlagKeyboard';
import { type RulerMarkerFlagsModel } from './useRulerMarkerFlags';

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
    const { markers, flags, menu } = model;

    const openFlagMenu = (markerId: string, x: number, y: number, fromKeyboard: boolean): void => {
        // A long press sends no mouse down, and the menu must not come back to an item.
        if (!fromKeyboard) {
            releaseHeaderFocus();
        }
        model.setActiveId(markerId);
        model.setMenu({ kind: 'marker', x, y, markerId, fromKeyboard });
    };

    const keyboard = useMarkerFlagKeyboard({
        model,
        surfaceRef,
        pixelsPerBeat,
        scrollX,
        onMenu: (markerId, x, y) => openFlagMenu(markerId, x, y, true),
    });

    const project = createMusicalPositionProjector({
        transport,
        tempoMap: null,
        timeSignatureMap: meterMap,
    });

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

                        return (
                            <RulerFlagItem
                                key={flag.id}
                                flag={flag}
                                marker={marker}
                                label={`${marker.name}, ${describeMarkerPosition(flag.beat, project)}`}
                                model={model}
                                keyboard={keyboard}
                                onPointerMenu={(markerId, x, y) => openFlagMenu(markerId, x, y, false)}
                                onPressTakenByMenu={onPressTakenByMenu}
                            />
                        );
                    })}
                </div>
            ) : null}
            <StatusAnnouncement announcement={keyboard.announcement} />
            {menu ? (
                // The menu is portalled out, but its focus still bubbles here: a marker's menu holds its flag's.
                <div
                    className="contents"
                    onFocus={() => {
                        if (menu.kind === 'marker') {
                            keyboard.holdFocus(menu.markerId);
                        }
                    }}
                >
                    <RulerMarkerMenu
                        menu={menu}
                        markerColor={
                            menu.kind === 'marker'
                                ? markers.find((marker) => marker.id === menu.markerId)?.color
                                : undefined
                        }
                        onClose={() => {
                            keyboard.releaseFocus();
                            model.setMenu(null);
                        }}
                        onAdd={addMarkerAt}
                        onRename={model.startRename}
                        onColor={setMarkerFlagColor}
                        onDelete={(markerId, fromKeyboard) => void keyboard.deleteMarker(markerId, fromKeyboard)}
                    />
                </div>
            ) : null}
        </>
    );
};
