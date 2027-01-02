/**
 * VirtualKeyboard — Logic Pro–style on-screen piano keyboard.
 *
 * Layout strategy:
 * - Each white key is a fixed 28px wide. The full keyboard is 9 octaves = 63 whites + C8 = 64 whites = 1792px total.
 * - Black keys are absolutely positioned over the white key row using exact pixel math.
 * - The keyboard container scrolls horizontally. On mount and on each octave change it puts the
 *   octave below the playable one at the left edge, or as much of it as fits beside the playable keys,
 *   and it keeps to that as the keybed's width changes.
 * - Mouse: pointerdown = noteOn, pointerup = noteOff. Drag across keys glides. A white-key
 *   pointerdown calls setPointerCapture, so dragging off the key keeps it sounding until
 *   pointerup; re-entering the same held key does not re-trigger it. A global pointerup AND
 *   pointercancel handler releases the held note even when the gesture ends or is cancelled
 *   off the panel. Because capture retargets boundary events to the capture element, a
 *   glissando is driven by `pointermove` + hit-testing (`glideToPoint`), not by
 *   `pointerenter` on the neighbouring key — that never fires once a pointer is captured.
 * - Computer keyboard (ASDFGHJKL; = white keys, WETYUOP = black keys): while the panel is
 *   mounted it owns the keyboard. Window capture-phase listeners run before any target or
 *   bubble listener, so musical keys play regardless of focus and every other unmodified key
 *   is swallowed before the global shortcut layer or any other window listener sees it.
 *   Cmd/Ctrl chords, text fields, selects, modal surfaces and Tab pass through; Esc closes.
 *   Keys are matched by physical position (event.code) so the layout works on non-QWERTY
 *   keyboards. Z/X = octave down/up.
 * - Routes through triggerLiveNoteOn/Off use cases → same path as a physical MIDI controller.
 */

import { type ReactElement, useEffect, useRef, useSyncExternalStore } from 'react';

import { DawPanelSurface } from '#/components/daw/DawPanelSurface';
import { Row } from '#/components/layout';
import {
    currentKeyboardLayoutMap,
    loadKeyboardLayoutMap,
    subscribeKeyboardLayoutMap,
} from '#/infra/keyboardLayout/keyboardLayoutMap';
import { useStore } from '#/infra/store/useStore';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { trackStore, type TrackStoreState } from '#/modules/Arrangement/stores';

import { defaultWorkspaceState, workspaceStore } from '../../stores/workspaceStore';

import { useKeybedScroll } from './virtualKeyboard/useKeybedScroll';
import { useVirtualKeyboardInput } from './virtualKeyboard/useVirtualKeyboardInput';
import { useVirtualKeyboardNotes, useVirtualKeyboardTeardown } from './virtualKeyboard/useVirtualKeyboardNotes';
import { useVirtualKeyboardPointer } from './virtualKeyboard/useVirtualKeyboardPointer';
import { VirtualKeyboardKeybed } from './virtualKeyboard/VirtualKeyboardKeybed';
import { VirtualKeyboardToolbar } from './virtualKeyboard/VirtualKeyboardToolbar';

type VirtualKeyboardProps = {
    onClose?: () => void;
};

const getServerKeyboardLayoutMap = (): null => null;

const selectSelectedTrackColor = (state: TrackStoreState | null): string | null => {
    if (state === null) {
        return null;
    }
    const selected = state.tracks.find((track) => track.id === state.selectedTrackId);
    return selected === undefined ? null : selected.color;
};

export const VirtualKeyboard = ({ onClose }: VirtualKeyboardProps): ReactElement => {
    const workspace = useStore(workspaceStore, defaultWorkspaceState);
    const octave = workspace.virtualKeyboardOctave;
    const velocity = workspace.virtualKeyboardVelocity;
    const trackColor = useStoreSelector(trackStore, selectSelectedTrackColor);
    const layoutMap = useSyncExternalStore(
        subscribeKeyboardLayoutMap,
        currentKeyboardLayoutMap,
        getServerKeyboardLayoutMap
    );

    useEffect(() => {
        const refreshLayout = (): void => {
            void loadKeyboardLayoutMap();
        };
        refreshLayout();
        window.addEventListener('focus', refreshLayout);
        return () => {
            window.removeEventListener('focus', refreshLayout);
        };
    }, []);

    const scrollRef = useRef<HTMLDivElement>(null);
    const panelRef = useRef<HTMLDivElement>(null);

    const notes = useVirtualKeyboardNotes(velocity);
    const pointer = useVirtualKeyboardPointer({
        triggerNoteOn: notes.triggerNoteOn,
        triggerNoteOff: notes.triggerNoteOff,
    });
    const input = useVirtualKeyboardInput({
        octave,
        onClose,
        triggerNoteOn: notes.triggerNoteOn,
        triggerNoteOff: notes.triggerNoteOff,
        panelRef,
    });
    useVirtualKeyboardTeardown({
        releaseHeldNotes: () => {
            input.clearHeldKeyboardState();
            notes.releaseAllHeldNotes();
            pointer.clearMouseNote();
        },
        clearPendingNoteOnAttempts: notes.clearPendingNoteOnAttempts,
        releaseSoundingNotes: notes.releaseSoundingNotes,
    });

    useKeybedScroll(scrollRef, octave);

    return (
        <DawPanelSurface
            tone="dock"
            className="virtual-keyboard h-full w-full select-none overflow-hidden"
            ref={panelRef}
            aria-label="Virtual Piano Keyboard"
            role="region"
        >
            {/* With the plate's 1px border: controls 12px in, keys 6px from the top, right and bottom. */}
            <Row align="stretch" gap={3} grow className="min-h-0 py-[5px] pr-[5px] pl-[11px]">
                <VirtualKeyboardToolbar
                    onClose={onClose}
                    liveNoteStatus={notes.liveNoteStatus}
                    octave={octave}
                    velocity={velocity}
                    layoutMap={layoutMap}
                />
                <VirtualKeyboardKeybed
                    pressedNotes={notes.pressedNotes}
                    octave={octave}
                    layoutMap={layoutMap}
                    trackColor={trackColor}
                    handlers={pointer.handlers}
                    onKeyNoteOn={input.triggerKeybedNoteOn}
                    onKeyNoteOff={input.triggerKeybedNoteOff}
                    onKeyBlur={input.releaseKeybedNotes}
                    scrollRef={scrollRef}
                />
            </Row>
        </DawPanelSurface>
    );
};
