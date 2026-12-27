/**
 * VirtualKeyboard — Logic Pro–style on-screen piano keyboard.
 *
 * Layout strategy:
 * - Each white key is a fixed 28px wide. The full keyboard is 9 octaves = 63 whites + C8 = 64 whites = 1792px total.
 * - Black keys are absolutely positioned over the white key row using exact pixel math.
 * - The keyboard container scrolls horizontally. On mount it scrolls to show the active octave.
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

import { type ReactElement, useLayoutEffect, useRef } from 'react';

import { Stack } from '#/components/layout';
import { useStore } from '#/infra/store/useStore';

import { defaultWorkspaceState, workspaceStore } from '../../stores/workspaceStore';

import { KEY_W, octaveToFirstWhiteIdx } from './virtualKeyboard/keyboardKeys';
import { useVirtualKeyboardInput } from './virtualKeyboard/useVirtualKeyboardInput';
import { useVirtualKeyboardNotes, useVirtualKeyboardTeardown } from './virtualKeyboard/useVirtualKeyboardNotes';
import { useVirtualKeyboardPointer } from './virtualKeyboard/useVirtualKeyboardPointer';
import { VirtualKeyboardKeybed } from './virtualKeyboard/VirtualKeyboardKeybed';
import { VirtualKeyboardToolbar } from './virtualKeyboard/VirtualKeyboardToolbar';

type VirtualKeyboardProps = {
    onClose?: () => void;
};

export const VirtualKeyboard = ({ onClose }: VirtualKeyboardProps): ReactElement => {
    const workspace = useStore(workspaceStore, defaultWorkspaceState);
    const octave = workspace.virtualKeyboardOctave;
    const velocity = workspace.virtualKeyboardVelocity;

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

    // Scroll to current octave on mount and when octave changes
    useLayoutEffect(() => {
        if (!scrollRef.current) {
            return;
        }
        const firstWhite = octaveToFirstWhiteIdx(octave);
        const targetScroll = firstWhite * KEY_W - 60;
        scrollRef.current.scrollLeft = Math.max(0, targetScroll);
    }, [octave]);

    return (
        <Stack
            className="h-full w-full select-none overflow-hidden rounded-[20px] border border-white/8 bg-[linear-gradient(180deg,rgba(18,18,20,0.98),rgba(11,11,13,0.98))] shadow-[inset_0_1px_0_rgba(255,255,255,0.04)]"
            ref={panelRef}
            aria-label="Virtual Piano Keyboard"
            role="region"
        >
            <VirtualKeyboardToolbar
                onClose={onClose}
                liveNoteStatus={notes.liveNoteStatus}
                octave={octave}
                velocity={velocity}
            />
            <VirtualKeyboardKeybed
                pressedNotes={notes.pressedNotes}
                octave={octave}
                handlers={pointer.handlers}
                scrollRef={scrollRef}
            />
        </Stack>
    );
};
