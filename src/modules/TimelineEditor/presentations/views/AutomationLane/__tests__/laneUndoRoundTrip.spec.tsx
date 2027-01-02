import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { pushUndoEntry } from '#/modules/Command/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { projectChannelBend } from '#/modules/MIDI/useCases';

import { type MidiCC, type MidiPitchBend } from '../../../../models/MidiNoteViewTypes';
import { CCLane } from '../CCLane';
import { PitchBendLane } from '../PitchBendLane';

vi.mock('#/components/daw/DawBlockedState', () => ({
    DawBlockedState: ({ title }: { title: string }) => (
        <div data-testid="blocked-state">
            <span>{title}</span>
        </div>
    ),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    isAppActionConflictError: vi.fn(() => false),
    commitUndoEntry: vi.fn(),
    createUndoEntry: vi.fn(),
    resetActionReplayAuthority: () => {
        throw new Error('Unexpected replay-authority reset in this lane fixture');
    },
    getExecutableAppActionEffect: vi.fn(() => null),
    describeAppActionRefusal: vi.fn(),
    isAppActionAdmissionRefusal: vi.fn(),
    executeUserAppAction: vi.fn(),
    executeAppAction: vi.fn(),
    pushUndoEntry: vi.fn(),
}));

// Mirrors the lanes' private coordinate math so click targets are derived, never
// hand-computed magic numbers.
const beatFromX = (x: number, beatWidth: number): number => Math.max(0, x / beatWidth);
// Lanes from 60px leave 17px free on top of the value scale, and point lanes 4px under it.
const scaleFromY = (y: number, height: number): number =>
    Math.max(0, Math.min(127, (1 - (y - 17) / (height - 4 - 17)) * 127));
const valueFromY = (y: number, height: number): number => Math.round(scaleFromY(y, height));

// Click target: x 40 → beat 1. Drag target: x 80 → beat 2.
const CLICK = { clientX: 40, clientY: 40 };
const DRAGGED = { clientX: 80, clientY: 20 };
const clickBeat = beatFromX(CLICK.clientX, 40);
const clickValue = valueFromY(CLICK.clientY, 84);
const draggedBeat = beatFromX(DRAGGED.clientX, 40);
const draggedValue = valueFromY(DRAGGED.clientY, 84);
// Where a seeded point at beat 0 sits, so that a drag from it ends where the pointer does.
const atScale = (value: number): { clientX: number; clientY: number } => ({
    clientX: 0,
    clientY: 17 + (1 - value / 127) * (84 - 4 - 17),
});
// The pitch-bend lane writes the signed wire delta, 0 at the middle of the value scale.
const pitchBendFromY = (y: number, height: number): number =>
    Math.max(-8192, Math.min(8191, Math.round((scaleFromY(y, height) / 63.5 - 1) * 8192)));
const clickPitchBend = pitchBendFromY(CLICK.clientY, 84);
const draggedPitchBend = pitchBendFromY(DRAGGED.clientY, 84);

const storedCCs = (): MidiCC[] => midiStore.value?.ccByClipId['clip-1'] ?? [];
const storedPBs = (): MidiPitchBend[] => midiStore.value?.pitchBendByClipId['clip-1'] ?? [];

/** The callbacks of the entry pushed at `index`, wrapped for store-driven rerenders. */
const entryAt = (index: number): { undo: () => void; redo: () => void } => {
    const call = vi.mocked(pushUndoEntry).mock.calls[index];
    const undoFn = call?.[1];
    const redoFn = call?.[2];
    if (!undoFn || !redoFn) {
        throw new Error(`Expected a pushed undo entry at ${index}`);
    }
    return {
        undo: () => {
            act(() => {
                undoFn();
            });
        },
        redo: () => {
            act(() => {
                redoFn();
            });
        },
    };
};

const lastEntry = (): { undo: () => void; redo: () => void } => entryAt(vi.mocked(pushUndoEntry).mock.calls.length - 1);

describe('lane undo round-trips (#4795)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        midiStore.set({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 84));
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    describe('CCLane', () => {
        const renderLane = (): void => {
            const scrollRef = { current: null };
            render(<CCLane clipId="clip-1" controller={1} beatWidth={40} contentWidth={800} scrollRef={scrollRef} />);
        };

        it('add: undo -> redo -> undo -> redo restores the same point identity', () => {
            renderLane();
            fireEvent.click(screen.getByRole('toolbar'), CLICK);

            const addedId = storedCCs()[0]?.id;
            expect(storedCCs()).toEqual([
                { id: addedId, controller: 1, value: clickValue, beat: clickBeat, channel: 0 },
            ]);
            const entry = lastEntry();

            entry.undo();
            expect(storedCCs()).toEqual([]);

            entry.redo();
            expect(storedCCs()).toEqual([
                { id: addedId, controller: 1, value: clickValue, beat: clickBeat, channel: 0 },
            ]);

            entry.undo();
            expect(storedCCs()).toEqual([]);

            entry.redo();
            expect(storedCCs()).toEqual([
                { id: addedId, controller: 1, value: clickValue, beat: clickBeat, channel: 0 },
            ]);
        });

        it('remove: undo re-creates the removed point under its own id, and redo still removes it', () => {
            midiStore.set({
                notesByClipId: {},
                ccByClipId: { 'clip-1': [{ id: 'cc-a', controller: 1, value: 40, beat: 2, channel: 1 }] },
                pitchBendByClipId: {},
            });
            renderLane();
            const point = document.querySelector('[data-cc-point="true"]');
            expect(point).not.toBeNull();

            fireEvent.doubleClick(point!);
            expect(storedCCs()).toEqual([]);
            const entry = lastEntry();

            entry.undo();
            expect(storedCCs()).toEqual([{ id: 'cc-a', controller: 1, value: 40, beat: 2, channel: 1 }]);

            entry.redo();
            expect(storedCCs()).toEqual([]);

            entry.undo();
            expect(storedCCs()).toEqual([{ id: 'cc-a', controller: 1, value: 40, beat: 2, channel: 1 }]);

            entry.redo();
            expect(storedCCs()).toEqual([]);
        });

        it('move: undo -> redo -> undo -> redo keeps addressing the same point', () => {
            midiStore.set({
                notesByClipId: {},
                ccByClipId: { 'clip-1': [{ id: 'cc-a', controller: 1, value: 20, beat: 0, channel: 0 }] },
                pitchBendByClipId: {},
            });
            renderLane();
            const point = document.querySelector('[data-cc-point="true"]');
            expect(point).not.toBeNull();

            fireEvent.pointerDown(point!, { pointerId: 2, button: 0, ...atScale(20) });
            fireEvent.pointerMove(point!, { pointerId: 2, clientX: DRAGGED.clientX, clientY: DRAGGED.clientY });
            fireEvent.pointerUp(point!, { pointerId: 2, clientX: DRAGGED.clientX, clientY: DRAGGED.clientY });

            expect(storedCCs()).toEqual([
                { id: 'cc-a', controller: 1, value: draggedValue, beat: draggedBeat, channel: 0 },
            ]);
            const entry = lastEntry();

            entry.undo();
            expect(storedCCs()).toEqual([{ id: 'cc-a', controller: 1, value: 20, beat: 0, channel: 0 }]);

            entry.redo();
            expect(storedCCs()).toEqual([
                { id: 'cc-a', controller: 1, value: draggedValue, beat: draggedBeat, channel: 0 },
            ]);

            entry.undo();
            expect(storedCCs()).toEqual([{ id: 'cc-a', controller: 1, value: 20, beat: 0, channel: 0 }]);

            entry.redo();
            expect(storedCCs()).toEqual([
                { id: 'cc-a', controller: 1, value: draggedValue, beat: draggedBeat, channel: 0 },
            ]);
        });

        it('a move recorded before a remove still applies after the remove undoes and redoes', () => {
            renderLane();
            fireEvent.click(screen.getByRole('toolbar'), CLICK);
            const addedId = storedCCs()[0]?.id;

            // Move the freshly added point, then double-click it away. Three
            // entries now stand: Add, Move, Remove.
            const handle = document.querySelector('[data-cc-point="true"]');
            expect(handle).not.toBeNull();
            fireEvent.pointerDown(handle!, { pointerId: 2, button: 0, clientX: CLICK.clientX, clientY: CLICK.clientY });
            fireEvent.pointerMove(handle!, { pointerId: 2, clientX: DRAGGED.clientX, clientY: DRAGGED.clientY });
            fireEvent.pointerUp(handle!, { pointerId: 2, clientX: DRAGGED.clientX, clientY: DRAGGED.clientY });
            expect(storedCCs()).toEqual([
                { id: addedId, controller: 1, value: draggedValue, beat: draggedBeat, channel: 0 },
            ]);

            fireEvent.doubleClick(handle!);
            expect(storedCCs()).toEqual([]);
            expect(vi.mocked(pushUndoEntry).mock.calls).toHaveLength(3);

            // Undoing all three must walk back through Remove, Move, Add — the
            // Move still names the restored point's id, so it applies.
            const removeEntry = entryAt(2);
            const moveEntry = entryAt(1);
            const addEntry = entryAt(0);

            removeEntry.undo();
            expect(storedCCs()).toEqual([
                { id: addedId, controller: 1, value: draggedValue, beat: draggedBeat, channel: 0 },
            ]);

            moveEntry.undo();
            expect(storedCCs()).toEqual([
                { id: addedId, controller: 1, value: clickValue, beat: clickBeat, channel: 0 },
            ]);

            addEntry.undo();
            expect(storedCCs()).toEqual([]);

            addEntry.redo();
            expect(storedCCs()).toEqual([
                { id: addedId, controller: 1, value: clickValue, beat: clickBeat, channel: 0 },
            ]);

            moveEntry.redo();
            expect(storedCCs()).toEqual([
                { id: addedId, controller: 1, value: draggedValue, beat: draggedBeat, channel: 0 },
            ]);

            removeEntry.redo();
            expect(storedCCs()).toEqual([]);
        });
    });

    describe('PitchBendLane', () => {
        const renderLane = (): void => {
            const scrollRef = { current: null };
            render(<PitchBendLane clipId="clip-1" beatWidth={40} contentWidth={800} scrollRef={scrollRef} />);
        };

        it('add: undo -> redo -> undo -> redo restores the same point identity', () => {
            renderLane();
            fireEvent.click(screen.getByRole('toolbar'), CLICK);

            const addedId = storedPBs()[0]?.id;
            expect(storedPBs()).toEqual([{ id: addedId, value: clickPitchBend, beat: clickBeat, channel: 0 }]);
            const entry = lastEntry();

            entry.undo();
            expect(storedPBs()).toEqual([]);

            entry.redo();
            expect(storedPBs()).toEqual([{ id: addedId, value: clickPitchBend, beat: clickBeat, channel: 0 }]);

            entry.undo();
            expect(storedPBs()).toEqual([]);

            entry.redo();
            expect(storedPBs()).toEqual([{ id: addedId, value: clickPitchBend, beat: clickBeat, channel: 0 }]);
        });

        it('remove: undo puts a point back where it stood among rows on its beat, so each channel keeps its bend', () => {
            // The player reads the last same-beat row that reaches a note, so a point restored at the end of the
            // list would take the bend from the channels whose wheels followed it.
            const rows = [
                { id: 'pb-centre', value: 0, beat: 2, channel: 0 },
                { id: 'pb-ch1', value: 4000, beat: 2, channel: 1, channelScoped: true },
                { id: 'pb-ch2', value: -3000, beat: 2, channel: 2, channelScoped: true },
            ];
            const bendInForce = () => {
                const points = projectChannelBend({
                    clips: [
                        {
                            clip: { startBeat: 0, endBeat: 8, midiOffsetBeats: 0 },
                            controlChanges: [],
                            pitchBends: storedPBs(),
                        },
                    ],
                    frameAtBeat: (beat) => beat * 24_000,
                });
                return [0, 1, 2].map(
                    (channel) => points.findLast((point) => !point.channelScoped || point.channel === channel)?.value
                );
            };
            midiStore.set({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: { 'clip-1': rows } });
            const before = bendInForce();
            expect(before).toEqual([0, 4000, -3000]);
            renderLane();

            // The lane lists same-beat points in store order, so the first is the centred row.
            fireEvent.doubleClick(document.querySelectorAll('[data-pb-point="true"]')[0]!);
            expect(storedPBs()).toEqual(rows.slice(1));
            const entry = lastEntry();

            entry.undo();
            expect(storedPBs()).toEqual(rows);
            expect(bendInForce()).toEqual(before);

            entry.redo();
            expect(storedPBs()).toEqual(rows.slice(1));

            entry.undo();
            expect(storedPBs()).toEqual(rows);
            expect(bendInForce()).toEqual(before);
        });

        it('remove: undo restores a recorded point with its channel-scoped mark', () => {
            const recorded = { id: 'pb-recorded', value: 40, beat: 2, channel: 1, channelScoped: true };
            midiStore.set({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: { 'clip-1': [recorded] } });
            renderLane();
            const point = document.querySelector('[data-pb-point="true"]');
            expect(point).not.toBeNull();

            fireEvent.doubleClick(point!);
            expect(storedPBs()).toEqual([]);
            const entry = lastEntry();

            entry.undo();
            expect(storedPBs()).toEqual([recorded]);

            entry.redo();
            expect(storedPBs()).toEqual([]);

            entry.undo();
            expect(storedPBs()).toEqual([recorded]);
        });

        it('remove: undo restores an MPE switch point with its noteStartOnly mark', () => {
            const switchRow = { id: 'pb-switch', value: 0, beat: 2, channel: 0, noteStartOnly: true };
            midiStore.set({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: { 'clip-1': [switchRow] } });
            renderLane();
            const point = document.querySelector('[data-pb-point="true"]');
            expect(point).not.toBeNull();

            fireEvent.doubleClick(point!);
            expect(storedPBs()).toEqual([]);
            const entry = lastEntry();

            entry.undo();
            expect(storedPBs()).toEqual([switchRow]);

            entry.redo();
            expect(storedPBs()).toEqual([]);

            entry.undo();
            expect(storedPBs()).toEqual([switchRow]);
        });

        it('remove: undo re-creates the removed point under its own id, and redo still removes it', () => {
            midiStore.set({
                notesByClipId: {},
                ccByClipId: {},
                pitchBendByClipId: { 'clip-1': [{ id: 'pb-a', value: 40, beat: 2, channel: 1 }] },
            });
            renderLane();
            const point = document.querySelector('[data-pb-point="true"]');
            expect(point).not.toBeNull();

            fireEvent.doubleClick(point!);
            expect(storedPBs()).toEqual([]);
            const entry = lastEntry();

            entry.undo();
            expect(storedPBs()).toEqual([{ id: 'pb-a', value: 40, beat: 2, channel: 1 }]);

            entry.redo();
            expect(storedPBs()).toEqual([]);

            entry.undo();
            expect(storedPBs()).toEqual([{ id: 'pb-a', value: 40, beat: 2, channel: 1 }]);

            entry.redo();
            expect(storedPBs()).toEqual([]);
        });

        it('move: undo -> redo -> undo -> redo keeps addressing the same point', () => {
            midiStore.set({
                notesByClipId: {},
                ccByClipId: {},
                pitchBendByClipId: { 'clip-1': [{ id: 'pb-a', value: 20, beat: 0, channel: 0 }] },
            });
            renderLane();
            const point = document.querySelector('[data-pb-point="true"]');
            expect(point).not.toBeNull();

            // A bend of 20 sits this far up the 0 to 127 scale.
            fireEvent.pointerDown(point!, { pointerId: 2, button: 0, ...atScale((20 / 8192 + 1) * 63.5) });
            fireEvent.pointerMove(point!, { pointerId: 2, clientX: DRAGGED.clientX, clientY: DRAGGED.clientY });
            fireEvent.pointerUp(point!, { pointerId: 2, clientX: DRAGGED.clientX, clientY: DRAGGED.clientY });

            const moved = { id: 'pb-a', value: draggedPitchBend, beat: draggedBeat, channel: 0 };
            expect(storedPBs()).toEqual([moved]);
            const entry = lastEntry();

            entry.undo();
            expect(storedPBs()).toEqual([{ id: 'pb-a', value: 20, beat: 0, channel: 0 }]);

            entry.redo();
            expect(storedPBs()).toEqual([moved]);

            entry.undo();
            expect(storedPBs()).toEqual([{ id: 'pb-a', value: 20, beat: 0, channel: 0 }]);

            entry.redo();
            expect(storedPBs()).toEqual([moved]);
        });
    });
});
