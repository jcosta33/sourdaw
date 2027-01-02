import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { pushUndoEntry } from '#/modules/Command/useCases';
import { addPitchBend, removePitchBend, movePitchBend, restorePitchBend } from '#/modules/MIDI/useCases';

import { type MidiPitchBend } from '../../../../models/MidiNoteViewTypes';
import { readClipPlayheadBeat } from '../../../helpers/clipPlayheadBeat';
import { PitchBendLane } from '../PitchBendLane';

vi.mock('../../../helpers/clipPlayheadBeat', () => ({
    readClipPlayheadBeat: vi.fn(() => undefined),
}));

vi.mock('#/components/daw/DawBlockedState', () => ({
    DawBlockedState: ({ title, description }: { title: string; description: string }) => (
        <div data-testid="blocked-state">
            <span>{title}</span>
            <span>{description}</span>
        </div>
    ),
}));

vi.mock('#/utils/Styles/cn', () => ({
    cn: (...inputs: (string | undefined | null | false | Record<string, boolean>)[]) => {
        const classes: string[] = [];
        for (const input of inputs) {
            if (typeof input === 'string') {
                classes.push(input);
            } else if (typeof input === 'object' && input !== null && !Array.isArray(input)) {
                for (const [key, value] of Object.entries(input)) {
                    if (value) {
                        classes.push(key);
                    }
                }
            }
        }
        return classes.join(' ');
    },
}));

const laneMocks = vi.hoisted(() => {
    const pitchBendByClipId: Record<string, MidiPitchBend[]> = {};
    return { midiState: { pitchBendByClipId } };
});

vi.mock('#/modules/MIDI/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/stores')>()),
    midiStore: {
        get value() {
            return laneMocks.midiState;
        },
    },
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

vi.mock('#/modules/MIDI/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/useCases')>()),
    addPitchBend: vi.fn((clipId: string, value: number, beat: number, channel: number = 0): MidiPitchBend => {
        const pb: MidiPitchBend = { id: `pb-${beat}-${value}`, value, beat, channel };
        const existing = laneMocks.midiState.pitchBendByClipId[clipId] ?? [];
        laneMocks.midiState.pitchBendByClipId[clipId] = [...existing, pb];
        return pb;
    }),
    removePitchBend: vi.fn((clipId: string, pbId: string): void => {
        const existing = laneMocks.midiState.pitchBendByClipId[clipId] ?? [];
        laneMocks.midiState.pitchBendByClipId[clipId] = existing.filter((point) => point.id !== pbId);
    }),
    restorePitchBend: vi.fn((clipId: string, row: MidiPitchBend, _previousOrder?: readonly { id: string }[]): void => {
        const existing = laneMocks.midiState.pitchBendByClipId[clipId] ?? [];
        laneMocks.midiState.pitchBendByClipId[clipId] = [...existing, row];
    }),
    movePitchBend: vi.fn((clipId: string, pbId: string, beat: number, value: number): void => {
        const existing = laneMocks.midiState.pitchBendByClipId[clipId] ?? [];
        laneMocks.midiState.pitchBendByClipId[clipId] = existing.map((point) =>
            point.id === pbId ? { ...point, beat, value } : point
        );
    }),
}));

vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn(<TData,>(store: { value: TData | null }, fallback?: TData) => store.value ?? fallback),
}));

// Mirrors PitchBendLane's private coordinate math so expected draw positions are derived,
// never hand-computed magic numbers. The values are the signed 14-bit wire delta:
// -8192 at the bottom, 0 at the middle of the value scale, 8191 at the top. Lanes from 60px leave
// 17px free above that scale and 4px under it.
const beatToX = (beat: number, beatWidth: number): number => beat * beatWidth;
const valueToY = (value: number, height: number): number =>
    17 + (1 - ((value / 8192 + 1) * 63.5) / 127) * (height - 4 - 17);
const beatFromX = (x: number, beatWidth: number): number => Math.max(0, x / beatWidth);
const valueFromY = (y: number, height: number): number => {
    const scale = Math.max(0, Math.min(127, (1 - (y - 17) / (height - 4 - 17)) * 127));

    return Math.max(-8192, Math.min(8191, Math.round((scale / 63.5 - 1) * 8192)));
};

describe('PitchBendLane', () => {
    const defaultProps = {
        clipId: 'clip-1',
        beatWidth: 40,
        contentWidth: 800,
        scrollRef: { current: null },
    };

    beforeEach(() => {
        vi.clearAllMocks();
        laneMocks.midiState = { pitchBendByClipId: {} };
    });

    it('should render without crashing with clipId', () => {
        render(<PitchBendLane {...defaultProps} />);
        expect(screen.getByRole('toolbar')).toBeInTheDocument();
    });

    it('should render blocked state when clipId is null', () => {
        render(<PitchBendLane {...defaultProps} clipId={null} />);
        expect(screen.getByTestId('blocked-state')).toBeInTheDocument();
        expect(screen.getByText('No clip selected')).toBeInTheDocument();
    });

    it('should render with correct aria-label', () => {
        render(<PitchBendLane {...defaultProps} />);
        expect(screen.getByLabelText('Pitch bend automation lane')).toBeInTheDocument();
    });

    it('should render add hint when no points exist', () => {
        render(<PitchBendLane {...defaultProps} />);
        expect(screen.getByText(/Click to add pitch bend points/)).toBeInTheDocument();
    });

    describe('adding a point from the keyboard', () => {
        it('is a tab stop that names Enter as its shortcut', () => {
            render(<PitchBendLane {...defaultProps} />);
            const lane = screen.getByRole('toolbar', { name: 'Pitch bend automation lane' });

            expect(lane).toHaveAttribute('tabindex', '0');
            expect(lane).toHaveAttribute('aria-keyshortcuts', 'Enter');
        });

        it('adds an undoable point on the line at the playhead on Enter and claims the key', () => {
            vi.mocked(readClipPlayheadBeat).mockReturnValue(3);
            laneMocks.midiState.pitchBendByClipId['clip-1'] = [
                { id: 'pb-late', value: -4000, beat: 4, channel: 0 },
                { id: 'pb-early', value: 1001, beat: 0, channel: 0 },
            ];
            render(<PitchBendLane {...defaultProps} />);

            expect(fireEvent.keyDown(screen.getByRole('toolbar'), { key: 'Enter' })).toBe(false);

            expect(addPitchBend).toHaveBeenCalledWith('clip-1', -2750, 3);
            expect(pushUndoEntry).toHaveBeenCalledWith(
                'Add pitch bend point',
                expect.any(Function),
                expect.any(Function)
            );
        });

        it('starts an empty lane at no bend', () => {
            vi.mocked(readClipPlayheadBeat).mockReturnValue(2);
            render(<PitchBendLane {...defaultProps} />);

            fireEvent.keyDown(screen.getByRole('toolbar'), { key: 'Enter' });

            expect(addPitchBend).toHaveBeenCalledWith('clip-1', 0, 2);
        });

        it('adds nothing while the playhead is outside the clip, yet still claims Enter', () => {
            vi.mocked(readClipPlayheadBeat).mockReturnValue(undefined);
            render(<PitchBendLane {...defaultProps} />);

            expect(fireEvent.keyDown(screen.getByRole('toolbar'), { key: 'Enter' })).toBe(false);
            expect(addPitchBend).not.toHaveBeenCalled();
        });

        it('leaves Enter from a point alone', () => {
            vi.mocked(readClipPlayheadBeat).mockReturnValue(1);
            laneMocks.midiState.pitchBendByClipId['clip-1'] = [{ id: 'pb-a', value: 0, beat: 0, channel: 0 }];
            const { container } = render(<PitchBendLane {...defaultProps} />);

            expect(fireEvent.keyDown(container.querySelector('[data-pb-point="true"]')!, { key: 'Enter' })).toBe(true);
            expect(addPitchBend).not.toHaveBeenCalled();
        });
    });

    describe('point rendering', () => {
        it('should render points for the clip sorted by beat', () => {
            laneMocks.midiState.pitchBendByClipId['clip-1'] = [
                { id: 'pb-b', value: 90, beat: 3, channel: 0 },
                { id: 'pb-a', value: 20, beat: 1, channel: 0 },
            ];
            const { container } = render(<PitchBendLane {...defaultProps} />);
            const points = container.querySelectorAll('[data-pb-point="true"]');
            expect(points).toHaveLength(2);
            expect(points[0]).toHaveAttribute('title', 'Beat 1.00: 20 (center: 0)');
            expect(points[1]).toHaveAttribute('title', 'Beat 3.00: 90 (center: 0)');
        });

        it('should always draw the center reference line on its ground where no bend sits', () => {
            vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 85));
            const fillRect = vi.spyOn(document.createElement('canvas').getContext('2d')!, 'fillRect');
            const scroller = document.createElement('div');
            // 800px of lane and the 5px of padding that leads into it.
            Object.defineProperty(scroller, 'clientWidth', { value: 805 });

            render(<PitchBendLane {...defaultProps} scrollRef={{ current: scroller }} />);

            expect(fillRect).toHaveBeenCalledWith(0, valueToY(0, 85), 800, expect.any(Number));
            vi.restoreAllMocks();
        });

        it('should draw a connecting polyline once more than one point exists', () => {
            laneMocks.midiState.pitchBendByClipId['clip-1'] = [
                { id: 'pb-a', value: -8192, beat: 0, channel: 0 },
                { id: 'pb-b', value: 8191, beat: 2, channel: 0 },
            ];
            const { container } = render(<PitchBendLane {...defaultProps} />);
            const polyline = container.querySelector('polyline');
            expect(polyline).not.toBeNull();
            const expectedPoints = `${beatToX(0, 40)},${valueToY(-8192, 80)} ${beatToX(2, 40)},${valueToY(8191, 80)}`;
            expect(polyline).toHaveAttribute('points', expectedPoints);
        });

        it('should not draw a polyline with zero or one point', () => {
            laneMocks.midiState.pitchBendByClipId['clip-1'] = [{ id: 'pb-a', value: 10, beat: 0, channel: 0 }];
            const { container } = render(<PitchBendLane {...defaultProps} />);
            expect(container.querySelector('polyline')).toBeNull();
        });
    });

    describe('adding a point', () => {
        beforeEach(() => {
            // 17px free on top of a 64px scale and 4px under it, so no bend sits on a whole pixel: y 49.
            vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 85));
        });

        afterEach(() => {
            vi.restoreAllMocks();
        });

        it('should add a pitch bend point at the clicked beat/value on container click', () => {
            render(<PitchBendLane {...defaultProps} />);
            const beat = beatFromX(48, defaultProps.beatWidth);
            const value = valueFromY(76, 85);

            fireEvent.click(screen.getByRole('toolbar'), { clientX: 48, clientY: 76 });

            expect(addPitchBend).toHaveBeenCalledWith('clip-1', value, beat);
            expect(pushUndoEntry).toHaveBeenCalledWith(
                'Add pitch bend point',
                expect.any(Function),
                expect.any(Function)
            );
        });

        it.each([
            { where: 'middle of the value scale', clientY: 49, expected: 0 },
            { where: 'top edge', clientY: 0, expected: 8191 },
            { where: 'bottom of the value scale', clientY: 81, expected: -8192 },
            { where: 'bottom edge', clientY: 85, expected: -8192 },
        ])('should write the signed wire delta $expected for a click at the $where', ({ clientY, expected }) => {
            render(<PitchBendLane {...defaultProps} />);

            fireEvent.click(screen.getByRole('toolbar'), { clientX: 40, clientY });

            expect(addPitchBend).toHaveBeenCalledWith('clip-1', expected, 1);
        });

        it('should store an unsigned zero for a click that rounds to the centre from below', () => {
            // A hair under the centre line: the product rounds to -0, which the store must not hold.
            vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, -0.001, 800, 85));
            render(<PitchBendLane {...defaultProps} />);

            fireEvent.click(screen.getByRole('toolbar'), { clientX: 48, clientY: 49 });

            const stored = vi.mocked(addPitchBend).mock.calls[0]?.[1];
            expect(Object.is(stored, 0)).toBe(true);
        });

        it('should wire undo/redo for an added point to remove/re-add it', () => {
            render(<PitchBendLane {...defaultProps} />);
            fireEvent.click(screen.getByRole('toolbar'), { clientX: 48, clientY: 76 });

            const undoFn = vi.mocked(pushUndoEntry).mock.calls[0]?.[1];
            const redoFn = vi.mocked(pushUndoEntry).mock.calls[0]?.[2];
            expect(undoFn).toBeDefined();
            expect(redoFn).toBeDefined();

            vi.mocked(removePitchBend).mockClear();
            undoFn!();
            expect(removePitchBend).toHaveBeenCalledWith('clip-1', expect.any(String));

            // Redo must re-add the point under its own id, so the undo side's
            // remove keeps naming a point the store holds.
            const addedPB = vi.mocked(addPitchBend).mock.results[0]?.value;
            expect(addedPB).toBeDefined();

            vi.mocked(addPitchBend).mockClear();
            redoFn!();
            expect(addPitchBend).toHaveBeenCalledWith(
                'clip-1',
                valueFromY(76, 85),
                beatFromX(48, defaultProps.beatWidth),
                0,
                addedPB?.id
            );
        });

        it('should not add a point when the click target is an existing pitch bend point', () => {
            laneMocks.midiState.pitchBendByClipId['clip-1'] = [{ id: 'pb-a', value: 10, beat: 0, channel: 0 }];
            const { container } = render(<PitchBendLane {...defaultProps} />);
            const point = container.querySelector('[data-pb-point="true"]');
            expect(point).not.toBeNull();

            fireEvent.click(point!, { clientX: 48, clientY: 76 });

            expect(addPitchBend).not.toHaveBeenCalled();
        });
    });

    describe('dragging a point', () => {
        beforeEach(() => {
            vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 84));
        });

        afterEach(() => {
            vi.restoreAllMocks();
        });

        const seedPoint = (): void => {
            laneMocks.midiState.pitchBendByClipId['clip-1'] = [{ id: 'pb-a', value: 20, beat: 0, channel: 0 }];
        };

        const readPoint = (): MidiPitchBend | undefined =>
            (laneMocks.midiState.pitchBendByClipId['clip-1'] ?? []).find((entry) => entry.id === 'pb-a');

        const getPoint = (container: HTMLElement): HTMLElement => {
            const point = container.querySelector<HTMLElement>('[data-pb-point="true"]');
            expect(point).not.toBeNull();
            return point!;
        };

        // Drag target. Derived, never hand-written.
        const draggedBeat = beatFromX(88, 40);
        const draggedValue = valueFromY(20, 84);
        // The seeded point's own position, so that a drag from it ends where the pointer does.
        const pressAtPoint = { clientX: 0, clientY: valueToY(20, 84) };

        it('centres every dot on its line, at both ends of the scale and of the clip', () => {
            laneMocks.midiState.pitchBendByClipId['clip-1'] = [
                { id: 'pb-a', value: -8192, beat: 0, channel: 0 },
                { id: 'pb-b', value: 0, beat: 2, channel: 0 },
                { id: 'pb-c', value: 8191, beat: 20, channel: 0 },
            ];
            const { container } = render(<PitchBendLane {...defaultProps} />);

            const dots = Array.from(container.querySelectorAll<HTMLElement>('[data-pb-point="true"]'), (dot) => [
                Number.parseFloat(dot.style.left),
                Number.parseFloat(dot.style.top),
            ]);
            expect(dots).toEqual([
                [0, 80],
                [80, expect.closeTo(valueToY(0, 84), 3)],
                [800, expect.closeTo(valueToY(8191, 84), 3)],
            ]);
            expect(container.querySelector('polyline')).toHaveAttribute(
                'points',
                `0,80 80,${valueToY(0, 84)} 800,${valueToY(8191, 84)}`
            );
        });

        it('shows the whole press area of a point at beat 0, where a click adds no second point', () => {
            seedPoint();
            const { container } = render(<PitchBendLane {...defaultProps} />);
            const point = getPoint(container);

            // Half of the 10px press area lies left of beat 0, and the lane clips that much further out.
            expect(point.style.left).toBe('0px');
            expect(point).toHaveClass('size-2.5', '-translate-x-1/2');
            expect(screen.getByRole('toolbar')).toHaveClass('overflow-clip');
            expect(screen.getByRole('toolbar').style.overflowClipMargin).toBe('5px');

            fireEvent.click(point, { clientX: -4, clientY: 40 });

            expect(addPitchBend).not.toHaveBeenCalled();
        });

        it.each([
            { to: 'bottom edge', clientY: 84, value: -8192 },
            { to: 'top edge', clientY: 0, value: 8191 },
        ])('reads $value when a point is dragged to the $to', ({ clientY, value }) => {
            seedPoint();
            const { container } = render(<PitchBendLane {...defaultProps} />);
            const point = getPoint(container);

            fireEvent.pointerDown(point, { pointerId: 2, button: 0, ...pressAtPoint });
            fireEvent.pointerMove(point, { pointerId: 2, clientX: 0, clientY });

            expect(readPoint()).toMatchObject({ beat: 0, value });
        });

        it('changes nothing on a press off the centre of the lowest bend at beat 0', () => {
            laneMocks.midiState.pitchBendByClipId['clip-1'] = [{ id: 'pb-a', value: -8192, beat: 0, channel: 0 }];
            const { container } = render(<PitchBendLane {...defaultProps} />);
            const point = getPoint(container);

            fireEvent.pointerDown(point, { pointerId: 2, button: 0, clientX: 4, clientY: 76 });
            fireEvent.pointerMove(point, { pointerId: 2, clientX: 4, clientY: 76 });
            fireEvent.pointerUp(point, { pointerId: 2, clientX: 4, clientY: 76 });

            expect(movePitchBend).toHaveBeenLastCalledWith('clip-1', 'pb-a', 0, -8192);
            expect(pushUndoEntry).not.toHaveBeenCalled();
            expect(readPoint()).toMatchObject({ beat: 0, value: -8192 });
        });

        it.each([
            { drag: 'straight up', clientX: 4, clientY: 45, beat: 0, value: valueFromY(49, 84) },
            { drag: 'sideways', clientX: 44, clientY: 76, beat: 1, value: -8192 },
        ])('moves a point pressed off its centre by the travel $drag', ({ clientX, clientY, beat, value }) => {
            laneMocks.midiState.pitchBendByClipId['clip-1'] = [{ id: 'pb-a', value: -8192, beat: 0, channel: 0 }];
            const { container } = render(<PitchBendLane {...defaultProps} />);
            const point = getPoint(container);

            fireEvent.pointerDown(point, { pointerId: 2, button: 0, clientX: 4, clientY: 76 });
            fireEvent.pointerMove(point, { pointerId: 2, clientX, clientY });

            expect(readPoint()).toMatchObject({ beat, value });
        });

        it('restores a point pressed off its centre, with no undo entry, when dragged away and back', () => {
            laneMocks.midiState.pitchBendByClipId['clip-1'] = [{ id: 'pb-a', value: -8192, beat: 0, channel: 0 }];
            const { container } = render(<PitchBendLane {...defaultProps} />);
            const point = getPoint(container);

            fireEvent.pointerDown(point, { pointerId: 2, button: 0, clientX: 4, clientY: 76 });
            fireEvent.pointerMove(point, { pointerId: 2, clientX: 44, clientY: 45 });
            fireEvent.pointerMove(point, { pointerId: 2, clientX: 4, clientY: 76 });
            fireEvent.pointerUp(point, { pointerId: 2, clientX: 4, clientY: 76 });

            expect(readPoint()).toMatchObject({ beat: 0, value: -8192 });
            expect(pushUndoEntry).not.toHaveBeenCalled();
        });

        it('does not jump an interior point pressed off its centre', () => {
            laneMocks.midiState.pitchBendByClipId['clip-1'] = [{ id: 'pb-a', value: 1234, beat: 2, channel: 0 }];
            const { container } = render(<PitchBendLane {...defaultProps} />);
            const point = getPoint(container);
            const pressY = valueToY(1234, 84) - 3;

            fireEvent.pointerDown(point, { pointerId: 2, button: 0, clientX: 83, clientY: pressY });
            fireEvent.pointerMove(point, { pointerId: 2, clientX: 123, clientY: pressY });

            expect(readPoint()).toMatchObject({ beat: 3, value: 1234 });
        });

        it('leaves a point before the start of the clip outside the lane', () => {
            laneMocks.midiState.pitchBendByClipId['clip-1'] = [{ id: 'pb-a', value: 0, beat: -1, channel: 0 }];
            const { container } = render(<PitchBendLane {...defaultProps} />);

            expect(getPoint(container).style.left).toBe('-40px');
        });

        it('should move a point via drag and push a Move undo entry on release when changed', () => {
            seedPoint();
            const { container } = render(<PitchBendLane {...defaultProps} />);
            const point = getPoint(container);

            fireEvent.pointerDown(point, { pointerId: 2, button: 0, ...pressAtPoint });
            fireEvent.pointerMove(point, { pointerId: 2, clientX: 88, clientY: 20 });

            expect(movePitchBend).toHaveBeenCalledWith('clip-1', 'pb-a', draggedBeat, draggedValue);

            fireEvent.pointerUp(point, { pointerId: 2, clientX: 88, clientY: 20 });

            expect(pushUndoEntry).toHaveBeenCalledWith(
                'Move pitch bend point',
                expect.any(Function),
                expect.any(Function)
            );
            const undoFn = vi.mocked(pushUndoEntry).mock.calls[0]?.[1];
            vi.mocked(movePitchBend).mockClear();
            undoFn!();
            expect(movePitchBend).toHaveBeenCalledWith('clip-1', 'pb-a', 0, 20);

            const redoFn = vi.mocked(pushUndoEntry).mock.calls[0]?.[2];
            vi.mocked(movePitchBend).mockClear();
            redoFn!();
            expect(movePitchBend).toHaveBeenCalledWith('clip-1', 'pb-a', draggedBeat, draggedValue);
        });

        it('should not push a Move undo entry when the drag ends without changing the point', () => {
            seedPoint();
            const { container } = render(<PitchBendLane {...defaultProps} />);
            const point = getPoint(container);

            fireEvent.pointerDown(point, { pointerId: 2, button: 0, ...pressAtPoint });
            fireEvent.pointerUp(point, { pointerId: 2, ...pressAtPoint });

            expect(pushUndoEntry).not.toHaveBeenCalled();
        });

        describe('touch, pen, and interrupted drags', () => {
            const setVisibility = (state: 'visible' | 'hidden'): void => {
                Object.defineProperty(document, 'visibilityState', {
                    configurable: true,
                    get: () => state,
                });
            };

            afterEach(() => {
                // Restoring a *value* would leave the own accessor shadowing jsdom's real
                // Document.prototype getter for the rest of the file; delete the property.
                Reflect.deleteProperty(document, 'visibilityState');
            });

            it('moves a point from a touch pointer, not only from a mouse', () => {
                seedPoint();
                const { container } = render(<PitchBendLane {...defaultProps} />);
                const point = getPoint(container);

                fireEvent.pointerDown(point, { pointerId: 7, pointerType: 'touch', ...pressAtPoint });
                fireEvent.pointerMove(point, { pointerId: 7, pointerType: 'touch', clientX: 88, clientY: 20 });

                expect(readPoint()).toEqual(expect.objectContaining({ beat: draggedBeat, value: draggedValue }));
            });

            it('moves a point from a pen pointer and commits the move on release', () => {
                seedPoint();
                const { container } = render(<PitchBendLane {...defaultProps} />);
                const point = getPoint(container);

                fireEvent.pointerDown(point, { pointerId: 9, pointerType: 'pen', ...pressAtPoint });
                fireEvent.pointerMove(point, { pointerId: 9, pointerType: 'pen', clientX: 88, clientY: 20 });

                expect(readPoint()?.value).toBe(draggedValue);

                fireEvent.pointerUp(point, { pointerId: 9, pointerType: 'pen', clientX: 88, clientY: 20 });
                expect(pushUndoEntry).toHaveBeenCalledWith(
                    'Move pitch bend point',
                    expect.any(Function),
                    expect.any(Function)
                );
            });

            it('opts the lane and its point handles out of the browser pan/zoom gesture', () => {
                seedPoint();
                const { container } = render(<PitchBendLane {...defaultProps} />);

                // Without touch-action: none the browser claims the stroke for panning and
                // cancels it mid-gesture, so a touch drag never completes.
                expect(screen.getByRole('toolbar').style.touchAction).toBe('none');
                expect(getPoint(container).style.touchAction).toBe('none');
            });

            it('takes pointer capture on the pressed point handle with the gesture pointer id', () => {
                seedPoint();
                const { container } = render(<PitchBendLane {...defaultProps} />);
                const point = getPoint(container);
                const capture = vi.spyOn(point, 'setPointerCapture');

                fireEvent.pointerDown(point, { pointerId: 6, button: 0, ...pressAtPoint });

                // jsdom's setPointerCapture is a no-op stub, so this establishes
                // only that the call is made on the pressed handle with the
                // gesture's pointer id — no test in this repo can prove the
                // browser retargets events.
                expect(capture).toHaveBeenCalledWith(6);
            });

            it('arms no drag when taking pointer capture fails', () => {
                seedPoint();
                const { container } = render(<PitchBendLane {...defaultProps} />);
                const point = getPoint(container);
                const capture = vi.spyOn(point, 'setPointerCapture').mockImplementation(() => {
                    throw new DOMException('NotAllowed', 'NotAllowedError');
                });

                // React re-dispatches a throwing handler as a window error event; swallow it in
                // the capture phase so this deliberate throw is not reported as a suite error.
                // try/finally so a later failing assertion cannot leak the global listener.
                const swallow = (event: Event): void => {
                    event.preventDefault();
                    event.stopImmediatePropagation();
                };
                window.addEventListener('error', swallow, true);
                try {
                    fireEvent.pointerDown(point, { pointerId: 3, button: 0, ...pressAtPoint });
                } finally {
                    window.removeEventListener('error', swallow, true);
                }

                // Capture is taken before the session is armed, so a capture the browser refused
                // leaves nothing latched.
                fireEvent.pointerMove(point, { pointerId: 3, clientX: 88, clientY: 20 });
                expect(movePitchBend).not.toHaveBeenCalled();

                // Arming first would leave a session with no capture, and the live-session guard
                // would then refuse every later press — the lane would be dead until it remounts.
                capture.mockRestore();
                fireEvent.pointerDown(point, { pointerId: 4, button: 0, ...pressAtPoint });
                fireEvent.pointerMove(point, { pointerId: 4, clientX: 88, clientY: 20 });
                expect(readPoint()?.beat).toBe(draggedBeat);
            });

            it('ignores a right-button press so the context menu is not also an edit', () => {
                seedPoint();
                const { container } = render(<PitchBendLane {...defaultProps} />);
                const point = getPoint(container);

                fireEvent.pointerDown(point, { pointerId: 4, button: 2, ...pressAtPoint });
                fireEvent.pointerMove(point, { pointerId: 4, clientX: 88, clientY: 20 });

                expect(movePitchBend).not.toHaveBeenCalled();

                // …and no gesture was latched, so the next primary press still drags.
                fireEvent.pointerDown(point, { pointerId: 5, button: 0, ...pressAtPoint });
                fireEvent.pointerMove(point, { pointerId: 5, clientX: 88, clientY: 20 });
                expect(readPoint()?.beat).toBe(draggedBeat);
            });

            it('pointercancel ends the drag, commits the undo entry, and stops further movement', () => {
                seedPoint();
                const { container } = render(<PitchBendLane {...defaultProps} />);
                const point = getPoint(container);

                fireEvent.pointerDown(point, { pointerId: 2, button: 0, ...pressAtPoint });
                fireEvent.pointerMove(point, { pointerId: 2, clientX: 88, clientY: 20 });
                expect(readPoint()?.value).toBe(draggedValue);

                fireEvent.pointerCancel(point, { pointerId: 2 });
                expect(pushUndoEntry).toHaveBeenCalledWith(
                    'Move pitch bend point',
                    expect.any(Function),
                    expect.any(Function)
                );

                vi.mocked(movePitchBend).mockClear();
                fireEvent.pointerMove(point, { pointerId: 2, clientX: 208, clientY: 40 });
                expect(movePitchBend).not.toHaveBeenCalled();

                // The trailing pointerup the browser still delivers must not commit a second entry.
                fireEvent.pointerUp(point, { pointerId: 2, clientX: 208, clientY: 40 });
                expect(pushUndoEntry).toHaveBeenCalledTimes(1);
            });

            it('releasing over empty lane after an Escape cancel adds no point', () => {
                seedPoint();
                const { container } = render(<PitchBendLane {...defaultProps} />);
                const point = getPoint(container);
                const lane = screen.getByRole('toolbar');

                fireEvent.pointerDown(point, { pointerId: 2, button: 0, ...pressAtPoint });
                fireEvent.pointerMove(point, { pointerId: 2, clientX: 88, clientY: 20 });
                fireEvent.keyDown(window, { key: 'Escape' });

                // The release lands on empty lane, so its click targets the lane container.
                fireEvent.pointerUp(lane, { pointerId: 2, button: 0, clientX: 300, clientY: 40 });
                fireEvent.click(lane, { button: 0, clientX: 300, clientY: 40 });

                expect(laneMocks.midiState.pitchBendByClipId['clip-1']).toEqual([
                    { id: 'pb-a', value: 20, beat: 0, channel: 0 },
                ]);
                expect(pushUndoEntry).not.toHaveBeenCalled();
            });

            it('Escape mid-drag puts the point back where it was pressed and records no undo entry', () => {
                seedPoint();
                const { container } = render(<PitchBendLane {...defaultProps} />);
                const point = getPoint(container);

                fireEvent.pointerDown(point, { pointerId: 2, button: 0, ...pressAtPoint });
                fireEvent.pointerMove(point, { pointerId: 2, clientX: 88, clientY: 20 });
                expect(readPoint()).toEqual(expect.objectContaining({ beat: draggedBeat, value: draggedValue }));
                expect(point.className).toContain('cursor-grabbing');

                fireEvent.keyDown(window, { key: 'Escape' });

                expect(laneMocks.midiState.pitchBendByClipId['clip-1']).toEqual([
                    { id: 'pb-a', value: 20, beat: 0, channel: 0 },
                ]);
                expect(pushUndoEntry).not.toHaveBeenCalled();
                expect(point.className).not.toContain('cursor-grabbing');

                fireEvent.pointerMove(point, { pointerId: 2, clientX: 208, clientY: 40 });
                fireEvent.pointerUp(point, { pointerId: 2, clientX: 208, clientY: 40 });
                expect(readPoint()).toEqual(expect.objectContaining({ beat: 0, value: 20 }));
                expect(pushUndoEntry).not.toHaveBeenCalled();
            });

            it('losing window focus finalizes a latched drag', () => {
                seedPoint();
                const { container } = render(<PitchBendLane {...defaultProps} />);
                const point = getPoint(container);

                fireEvent.pointerDown(point, { pointerId: 2, button: 0, ...pressAtPoint });
                fireEvent.pointerMove(point, { pointerId: 2, clientX: 88, clientY: 20 });

                fireEvent(window, new Event('blur'));

                expect(pushUndoEntry).toHaveBeenCalledWith(
                    'Move pitch bend point',
                    expect.any(Function),
                    expect.any(Function)
                );

                vi.mocked(movePitchBend).mockClear();
                fireEvent.pointerMove(point, { pointerId: 2, clientX: 208, clientY: 40 });
                expect(movePitchBend).not.toHaveBeenCalled();
            });

            it('hiding the tab finalizes a latched drag', () => {
                seedPoint();
                const { container } = render(<PitchBendLane {...defaultProps} />);
                const point = getPoint(container);

                fireEvent.pointerDown(point, { pointerId: 2, button: 0, ...pressAtPoint });
                fireEvent.pointerMove(point, { pointerId: 2, clientX: 88, clientY: 20 });

                setVisibility('hidden');
                fireEvent(document, new Event('visibilitychange'));

                expect(pushUndoEntry).toHaveBeenCalledWith(
                    'Move pitch bend point',
                    expect.any(Function),
                    expect.any(Function)
                );

                vi.mocked(movePitchBend).mockClear();
                fireEvent.pointerMove(point, { pointerId: 2, clientX: 208, clientY: 40 });
                expect(movePitchBend).not.toHaveBeenCalled();
            });

            it('a still-visible tab firing visibilitychange leaves the drag running', () => {
                seedPoint();
                const { container } = render(<PitchBendLane {...defaultProps} />);
                const point = getPoint(container);

                fireEvent.pointerDown(point, { pointerId: 2, button: 0, ...pressAtPoint });
                setVisibility('visible');
                fireEvent(document, new Event('visibilitychange'));

                expect(pushUndoEntry).not.toHaveBeenCalled();

                fireEvent.pointerMove(point, { pointerId: 2, clientX: 88, clientY: 20 });
                expect(readPoint()?.value).toBe(draggedValue);
            });

            it('losing capture without a release finalizes the gesture', () => {
                seedPoint();
                const { container } = render(<PitchBendLane {...defaultProps} />);
                const point = getPoint(container);

                fireEvent.pointerDown(point, { pointerId: 2, button: 0, ...pressAtPoint });
                fireEvent.pointerMove(point, { pointerId: 2, clientX: 88, clientY: 20 });
                fireEvent.lostPointerCapture(point, { pointerId: 2 });

                expect(pushUndoEntry).toHaveBeenCalledTimes(1);

                vi.mocked(movePitchBend).mockClear();
                fireEvent.pointerMove(point, { pointerId: 2, clientX: 208, clientY: 40 });
                expect(movePitchBend).not.toHaveBeenCalled();
            });

            it('a drag survives the pressed point handle unmounting mid-gesture', () => {
                seedPoint();
                const view = render(<PitchBendLane {...defaultProps} />);
                const point = getPoint(view.container);

                fireEvent.pointerDown(point, { pointerId: 2, pointerType: 'touch', ...pressAtPoint });
                fireEvent.pointerMove(point, { pointerId: 2, clientX: 88, clientY: 20 });
                expect(readPoint()?.value).toBe(draggedValue);

                // Focusing another clip unmounts every handle belonging to this one.
                view.rerender(<PitchBendLane {...defaultProps} clipId="clip-2" />);
                expect(view.container.querySelector('[data-pb-point="true"]')).toBeNull();

                // The release now lands on the lane itself; it must still commit the gesture.
                fireEvent.pointerUp(screen.getByRole('toolbar'), { pointerId: 2, clientX: 88, clientY: 20 });

                expect(pushUndoEntry).toHaveBeenCalledWith(
                    'Move pitch bend point',
                    expect.any(Function),
                    expect.any(Function)
                );
            });

            it('a second finger releasing does not end the drag owned by the first', () => {
                seedPoint();
                const { container } = render(<PitchBendLane {...defaultProps} />);
                const point = getPoint(container);

                fireEvent.pointerDown(point, { pointerId: 1, pointerType: 'touch', ...pressAtPoint });
                fireEvent.pointerMove(point, { pointerId: 1, clientX: 88, clientY: 20 });
                fireEvent.pointerUp(point, { pointerId: 2, pointerType: 'touch', clientX: 208, clientY: 40 });

                expect(pushUndoEntry).not.toHaveBeenCalled();

                fireEvent.pointerMove(point, { pointerId: 1, clientX: 48, clientY: 40 });
                expect(readPoint()?.beat).toBe(beatFromX(48, 40));
            });

            it('a second finger moving does not steer the drag owned by the first', () => {
                seedPoint();
                const { container } = render(<PitchBendLane {...defaultProps} />);
                const point = getPoint(container);

                fireEvent.pointerDown(point, { pointerId: 1, pointerType: 'touch', ...pressAtPoint });
                fireEvent.pointerMove(point, { pointerId: 2, pointerType: 'touch', clientX: 88, clientY: 20 });

                expect(readPoint()?.beat).toBe(0);

                // …and pointer 1 still owns the gesture, so the drag was ignored, not killed.
                fireEvent.pointerMove(point, { pointerId: 1, clientX: 88, clientY: 20 });
                expect(readPoint()?.beat).toBe(draggedBeat);
            });

            it('a second pointerdown while a drag is live does not steal the gesture', () => {
                seedPoint();
                const { container } = render(<PitchBendLane {...defaultProps} />);
                const point = getPoint(container);

                fireEvent.pointerDown(point, { pointerId: 1, pointerType: 'touch', ...pressAtPoint });
                fireEvent.pointerDown(point, { pointerId: 2, pointerType: 'touch', clientX: 208, clientY: 40 });

                // Pointer 1 still owns the gesture, so its move is the one that lands.
                fireEvent.pointerMove(point, { pointerId: 1, clientX: 88, clientY: 20 });
                expect(readPoint()?.value).toBe(draggedValue);
            });

            it('moving over the lane without pressing writes nothing', () => {
                seedPoint();
                render(<PitchBendLane {...defaultProps} />);

                fireEvent.pointerMove(screen.getByRole('toolbar'), { pointerId: 1, clientX: 88, clientY: 20 });

                expect(movePitchBend).not.toHaveBeenCalled();
            });

            it('unmounting mid-drag commits the undo entry rather than dropping it', () => {
                seedPoint();
                const view = render(<PitchBendLane {...defaultProps} />);
                const point = getPoint(view.container);

                fireEvent.pointerDown(point, { pointerId: 2, button: 0, ...pressAtPoint });
                fireEvent.pointerMove(point, { pointerId: 2, clientX: 88, clientY: 20 });
                expect(pushUndoEntry).not.toHaveBeenCalled();

                view.unmount();

                expect(pushUndoEntry).toHaveBeenCalledWith(
                    'Move pitch bend point',
                    expect.any(Function),
                    expect.any(Function)
                );
            });

            it('commits the drag even when releasing capture throws', () => {
                seedPoint();
                const { container } = render(<PitchBendLane {...defaultProps} />);
                const point = getPoint(container);

                fireEvent.pointerDown(point, { pointerId: 2, button: 0, ...pressAtPoint });
                fireEvent.pointerMove(point, { pointerId: 2, clientX: 88, clientY: 20 });

                // Browsers throw InvalidPointerId when capture was already dropped (e.g. on cancel).
                vi.spyOn(point, 'releasePointerCapture').mockImplementation(() => {
                    throw new DOMException('InvalidPointerId', 'NotFoundError');
                });
                fireEvent.pointerCancel(point, { pointerId: 2 });

                expect(pushUndoEntry).toHaveBeenCalledWith(
                    'Move pitch bend point',
                    expect.any(Function),
                    expect.any(Function)
                );
            });
        });
    });

    describe('removing a point', () => {
        it('should remove a point on double-click and push a Remove undo entry', () => {
            laneMocks.midiState.pitchBendByClipId['clip-1'] = [{ id: 'pb-a', value: 20, beat: 0, channel: 0 }];
            const { container } = render(<PitchBendLane {...defaultProps} />);
            const point = container.querySelector('[data-pb-point="true"]');
            expect(point).not.toBeNull();

            fireEvent.doubleClick(point!);

            expect(removePitchBend).toHaveBeenCalledWith('clip-1', 'pb-a');
            expect(pushUndoEntry).toHaveBeenCalledWith(
                'Remove pitch bend point',
                expect.any(Function),
                expect.any(Function)
            );

            const undoFn = vi.mocked(pushUndoEntry).mock.calls[0]?.[1];
            undoFn!();
            expect(restorePitchBend).toHaveBeenCalledWith('clip-1', { id: 'pb-a', value: 20, beat: 0, channel: 0 }, [
                { id: 'pb-a' },
            ]);
        });

        it('should hand the whole removed row, its channel-scoped mark included, to the undo entry', () => {
            const recorded = { id: 'pb-r', value: 20, beat: 0, channel: 1, channelScoped: true };
            laneMocks.midiState.pitchBendByClipId['clip-1'] = [recorded];
            const { container } = render(<PitchBendLane {...defaultProps} />);

            fireEvent.doubleClick(container.querySelector('[data-pb-point="true"]')!);
            vi.mocked(pushUndoEntry).mock.calls[0]?.[1]();

            expect(restorePitchBend).toHaveBeenCalledWith('clip-1', recorded, [{ id: 'pb-r' }]);
        });
    });
});
