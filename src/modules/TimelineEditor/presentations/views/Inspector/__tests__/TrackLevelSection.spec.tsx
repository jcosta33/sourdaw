import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';
import { midiLearnStore, sanitizeMidiLearnState } from '#/modules/ControlSurface/stores';
import { FADER_MAX_GAIN } from '#/utils/audioLevelLaw';

import { positionToGain } from '../../../helpers/trackLevelReadout';
import { TrackLevelSection } from '../TrackLevelSection';

import type { Track } from '../../../../models/TrackViewTypes';

const mockSetTrackGain = vi.fn();
const mockSetTrackPan = vi.fn();
const mockExecuteAppAction = vi.fn();
const mockReleaseTouchAutomation = vi.fn();

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/useCases')>();
    return {
        ...actual,
        setTrackNotes: vi.fn(),
        setTrackColor: vi.fn(),
        setTrackPan: (...args: unknown[]) => mockSetTrackPan(...args),
        setTrackGain: (...args: unknown[]) => mockSetTrackGain(...args),
    };
});

vi.mock('#/modules/Command/useCases', () => ({
    isAppActionConflictError: vi.fn(() => false),
    commitUndoEntry: vi.fn(),
    createUndoEntry: vi.fn(),
    commitRedoInverseCapture: vi.fn(),
    readUndoEntryForInverse: vi.fn<typeof import('#/modules/Command/useCases').readUndoEntryForInverse>(() => null),

    describeAppActionRefusal: vi.fn(),
    isAppActionAdmissionRefusal: vi.fn(),
    executeUserAppAction: vi.fn(),
    executeUserAppActionBatch: vi.fn(),
    executeAppAction: (...args: unknown[]) => mockExecuteAppAction(...args),
    executeAppActionBatch: vi.fn(),
    getExecutableAppActionEffect: vi.fn(),
    REDO_NOT_APPLIED: Symbol('REDO_NOT_APPLIED'),
    UNDO_CONFLICT: Symbol('UNDO_CONFLICT'),
    isAppActionCommittedError: vi.fn(() => false),
    pushUndoEntry: vi.fn(),
    resetActionReplayAuthority: vi.fn(),
    syncActionReplayMetadata: vi.fn(),
}));

vi.mock('#/modules/Automation/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Automation/useCases')>();
    return {
        ...actual,
        buildOfflineModulatorPlans: vi.fn(() => []),
        captureAutomationRecordingRollback: vi.fn(),
        clipAutomationMoveStateMatches: vi.fn(),
        cloneClipAutomationLanes: vi.fn(),
        cloneTrackAutomationLanes: vi.fn(() => []),
        duplicateClipAutomation: vi.fn(),
        duplicateClipAutomationBatch: vi.fn(),
        getAutomationLaneCeiling: vi.fn(),
        getAutomationLanes: vi.fn(),
        getAutomationValueAtBeat: vi.fn(),
        getClipAutomationMoveState: vi.fn(),
        isExactAutomationLaneSnapshots: actual.isExactAutomationLaneSnapshots,
        isExactClipAutomationMoveSnapshots: actual.isExactClipAutomationMoveSnapshots,
        isRecordingIntoPlayingLane: vi.fn(() => false),
        recordAutomationValue: vi.fn(),
        releaseTouchAutomation: (...args: unknown[]) => mockReleaseTouchAutomation(...args),
        releaseTouchAutomationForTrack: vi.fn(),
        removeAutomationLane: vi.fn(),
        removeAutomationLanesForTrack: vi.fn(),
        removeMapping: vi.fn(),
        removeModulator: vi.fn(),
        restoreAutomationLanes: vi.fn(),
        restoreAutomationLanesAtPositions: vi.fn(),
        restoreClipAutomationMoveState: vi.fn(),
        restoreTrackModulationReferences: vi.fn(),
        shiftClipAutomation: vi.fn(),
    };
});

vi.mock('#/utils/platformCapabilities', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/utils/platformCapabilities')>();
    return {
        ...actual,
        getPlatformCapabilities: () => ({ ...actual.getPlatformCapabilities(), hasMidiInput: true, degradations: [] }),
    };
});

const mockTrack: Track = {
    id: 'track-1',
    name: 'Test Track',
    kind: 'audio',
    muted: false,
    soloed: false,
    armed: false,
    gain: 0.75,
    pan: 10,
    color: '#ff0000',
    clips: [],
    devices: [],
    midiFx: [],
    sends: [],
    frozen: false,
    freezeState: { status: 'unfrozen' },
    parentId: null,
    collapsed: false,
    inputMonitoring: 'auto',
    hidden: false,
    disabled: false,
    height: 100,
    outputId: 'master',
    automationMode: 'read',
    groupId: null,
    soloSafe: false,
    notes: '',
    inputId: null,
    activeAlternativeId: 'alt-1',
    alternatives: [],
    vcaGroupId: null,
    midiOutputTrackId: null,
    followChordTrack: false,
};

const gainControl = (): HTMLElement => screen.getByRole('spinbutton', { name: 'Test Track volume' });
const vcaControl = (): HTMLElement => screen.getByRole('spinbutton', { name: 'Test Track level' });
const vcaSlider = (): HTMLElement => screen.getByRole('slider', { name: 'Test Track level' });
const panControl = (): HTMLElement => screen.getByRole('spinbutton', { name: 'Test Track pan' });

/** A press at y=100 moved to `clientY`, still held. Each pixel upwards is half a step. */
function drag(control: HTMLElement, clientY: number): void {
    fireEvent.pointerDown(control, { button: 0, pointerId: 1, clientY: 100 });
    fireEvent.pointerMove(control, { pointerId: 1, clientY });
}

function lift(control: HTMLElement): void {
    fireEvent.pointerUp(control, { pointerId: 1 });
}

function typeInto(control: HTMLElement, text: string): void {
    fireEvent.keyDown(control, { key: 'Enter' });
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: text } });
    fireEvent.keyDown(input, { key: 'Enter' });
}

/** The shipped slider with a 100px box, so a pointer's x is its travel position. */
function readSliderRoot(): HTMLElement {
    const root = vcaSlider().closest('[data-slot="slider"]');
    if (!(root instanceof HTMLElement)) {
        throw new TypeError('Missing Slider root');
    }
    vi.spyOn(root, 'getBoundingClientRect').mockReturnValue({
        x: 0,
        y: 0,
        top: 0,
        bottom: 20,
        left: 0,
        right: 100,
        width: 100,
        height: 20,
        toJSON: () => ({}),
    });
    return root;
}

/** Restating the saved level is not a gesture, so no automation pass may hear it. */
const unrecorded = { automationRecordingPolicy: 'suppressed' };

function gainWrite(gain: unknown, expectedGain = 0.75) {
    return { type: 'setTrackGain', payload: { trackId: 'track-1', gain, expectedGain } };
}

function panWrite(pan: number) {
    return { type: 'setTrackPan', payload: { trackId: 'track-1', pan, expectedPan: 10 } };
}

describe('TrackLevelSection', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockExecuteAppAction.mockResolvedValue(undefined);
        midiLearnStore.set(sanitizeMidiLearnState(undefined));
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    describe('what it shows', () => {
        it('shows the Volume readout in dB and the Pan readout, named for the track', () => {
            render(<TrackLevelSection track={mockTrack} />);

            expect(screen.getByText('Volume')).toBeInTheDocument();
            expect(screen.getByText('Pan')).toBeInTheDocument();
            expect(gainControl()).toHaveAttribute('aria-valuetext', '-2.5 dB');
            expect(panControl()).toHaveAttribute('aria-valuetext', 'R10');
            expect(screen.queryByRole('slider')).not.toBeInTheDocument();
        });

        it('reads silence as minus infinity', () => {
            render(<TrackLevelSection track={{ ...mockTrack, gain: 0 }} />);

            expect(gainControl()).toHaveAttribute('aria-valuetext', '-∞ dB');
        });

        it.each([
            [-20, 'L20'],
            [0, 'C'],
            [33.333_333, 'R33.3'],
        ])('reads pan %s as %s', (pan, text) => {
            render(<TrackLevelSection track={{ ...mockTrack, pan }} />);

            expect(panControl()).toHaveAttribute('aria-valuetext', text);
        });

        it('draws no MIDI learn key, and says on both readouts that there is a menu', () => {
            render(<TrackLevelSection track={mockTrack} />);

            expect(screen.queryByRole('button')).not.toBeInTheDocument();
            expect(screen.queryByRole('status')).not.toBeInTheDocument();
            expect(gainControl()).toHaveAccessibleDescription(/MIDI Learn menu/);
            expect(panControl()).toHaveAccessibleDescription(/MIDI Learn menu/);
        });
    });

    describe('MIDI Learn', () => {
        const readouts = [
            { name: 'volume', find: gainControl, targetType: 'trackGain' },
            { name: 'pan', find: panControl, targetType: 'trackPan' },
        ];

        it.each(readouts)('arms $name from the right-click menu of its readout', ({ find, targetType }) => {
            render(<TrackLevelSection track={mockTrack} />);

            fireEvent.contextMenu(find());
            fireEvent.click(screen.getByRole('menuitem', { name: 'MIDI Learn' }));

            expect(midiLearnStore.value?.learningTarget).toEqual({ targetType, trackId: 'track-1' });
            expect(find()).toHaveFocus();
            expect(screen.getByRole('status')).toHaveTextContent('Listening…');
        });

        it.each(readouts)(
            'opens the $name menu on Shift+F10 without typed entry or a write, and returns focus',
            ({ find }) => {
                render(<TrackLevelSection track={mockTrack} />);
                act(() => find().focus());

                fireEvent.keyDown(find(), { key: 'F10', shiftKey: true });
                const item = screen.getByRole('menuitem', { name: 'MIDI Learn' });
                expect(item).toHaveFocus();
                expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
                fireEvent.keyDown(item, { key: 'Escape' });

                expect(screen.queryByRole('menu')).not.toBeInTheDocument();
                expect(find()).toHaveFocus();
                expect(mockExecuteAppAction).not.toHaveBeenCalled();
            }
        );

        it.each(readouts)('starts no drag on a right press of the $name readout', ({ find }) => {
            render(<TrackLevelSection track={mockTrack} />);
            const control = find();

            fireEvent.pointerDown(control, { button: 2, pointerId: 1, clientY: 100 });
            fireEvent.pointerMove(control, { pointerId: 1, clientY: 80 });
            fireEvent.pointerUp(control, { button: 2, pointerId: 1 });

            expect(mockSetTrackGain).not.toHaveBeenCalled();
            expect(mockSetTrackPan).not.toHaveBeenCalled();
            expect(mockExecuteAppAction).not.toHaveBeenCalled();
        });

        it('shows a mapping under its own readout, and offers to remove it', () => {
            midiLearnStore.set({
                ...sanitizeMidiLearnState(undefined),
                mappings: [
                    {
                        id: 'pan-map',
                        channel: 0,
                        cc: 10,
                        targetType: 'trackPan',
                        trackId: 'track-1',
                        minValue: -50,
                        maxValue: 50,
                    },
                ],
            });
            render(<TrackLevelSection track={mockTrack} />);

            expect(screen.getByRole('status', { name: 'Test Track pan MIDI CC 10, channel 1' })).toHaveTextContent(
                'CC 10'
            );
            expect(panControl()).toHaveAccessibleDescription(/CC 10/);
            expect(gainControl()).not.toHaveAccessibleDescription(/CC 10/);

            fireEvent.contextMenu(panControl());

            expect(screen.getByRole('menuitem', { name: 'Remove MIDI CC 10 (ch 1)' })).toBeInTheDocument();
        });
    });

    describe('gain gestures', () => {
        it('previews a drag on the engine and writes it once on release', () => {
            render(<TrackLevelSection track={mockTrack} />);
            const control = gainControl();

            // Twenty pixels up reach the 70% of travel where the fader law puts unity.
            drag(control, 80);
            expect(mockSetTrackGain).toHaveBeenLastCalledWith('track-1', 1, true);
            expect(mockExecuteAppAction).not.toHaveBeenCalled();

            lift(control);
            expect(mockExecuteAppAction).toHaveBeenCalledTimes(1);
            expect(mockExecuteAppAction).toHaveBeenCalledWith(gainWrite(1));
            expect(mockSetTrackGain).not.toHaveBeenCalledWith('track-1', 1, false);
        });

        it('steps along the fader travel on an arrow key', () => {
            render(<TrackLevelSection track={mockTrack} />);

            fireEvent.keyDown(gainControl(), { key: 'ArrowUp' });

            expect(mockExecuteAppAction).toHaveBeenCalledWith(gainWrite(expect.closeTo(0.766, 3)));
        });

        it.each([
            ['0', 1],
            ['0 dB', 1],
            ['-inf', 0],
            ['-∞', 0],
            ['-6,5', expect.closeTo(0.473_151, 5)],
            ['−6', expect.closeTo(0.501_187, 5)],
        ])('writes typed %s as gain %s', (text, gain) => {
            render(<TrackLevelSection track={mockTrack} />);

            typeInto(gainControl(), text);

            expect(mockExecuteAppAction).toHaveBeenCalledTimes(1);
            expect(mockExecuteAppAction).toHaveBeenCalledWith(gainWrite(gain));
        });

        it('reads typed text in dB', () => {
            render(<TrackLevelSection track={mockTrack} />);

            typeInto(gainControl(), '-6');

            expect(mockExecuteAppAction).toHaveBeenCalledWith(gainWrite(expect.closeTo(0.501_187, 5)));
        });

        it.each(['12', '-70', 'loud', ''])('writes nothing for the typed text "%s"', (text) => {
            render(<TrackLevelSection track={mockTrack} />);

            typeInto(gainControl(), text);

            expect(mockExecuteAppAction).not.toHaveBeenCalled();
        });

        it.each(['Delete', 'Backspace'])('resets to 0 dB on %s', (key) => {
            render(<TrackLevelSection track={mockTrack} />);

            fireEvent.keyDown(gainControl(), { key });

            expect(mockExecuteAppAction).toHaveBeenCalledWith(gainWrite(1));
        });

        it('writes nothing for a drag that returns to where it began, and restores the engine', () => {
            render(<TrackLevelSection track={mockTrack} />);
            const control = gainControl();

            drag(control, 80);
            fireEvent.pointerMove(control, { pointerId: 1, clientY: 100 });
            lift(control);

            expect(mockExecuteAppAction).not.toHaveBeenCalled();
            expect(mockSetTrackGain).toHaveBeenLastCalledWith('track-1', 0.75, true, unrecorded);
        });

        it('writes nothing when the saved level changes under a drag', () => {
            const view = render(<TrackLevelSection track={mockTrack} />);
            const control = gainControl();
            drag(control, 80);

            view.rerender(<TrackLevelSection track={{ ...mockTrack, gain: 0.5 }} />);
            lift(control);

            expect(mockExecuteAppAction).not.toHaveBeenCalled();
            expect(mockSetTrackGain).toHaveBeenLastCalledWith('track-1', 0.5, true, unrecorded);
            expect(control).toHaveAttribute('aria-valuetext', '-6.0 dB');
        });

        it('restores the engine and releases touch when the section leaves mid-drag', () => {
            const view = render(<TrackLevelSection track={{ ...mockTrack, automationMode: 'touch' }} />);
            drag(gainControl(), 80);

            view.unmount();

            expect(mockExecuteAppAction).not.toHaveBeenCalled();
            expect(mockSetTrackGain).toHaveBeenLastCalledWith('track-1', 0.75, true, unrecorded);
            expect(mockReleaseTouchAutomation).toHaveBeenCalledWith('track-1', 'gain');
        });

        it('restores the engine when the write fails', async () => {
            const logged = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
            onTestFinished(() => {
                logged.mockRestore();
            });
            mockExecuteAppAction.mockRejectedValue(new Error('refused'));
            render(<TrackLevelSection track={mockTrack} />);

            fireEvent.keyDown(gainControl(), { key: 'Delete' });

            await waitFor(() => {
                expect(mockSetTrackGain).toHaveBeenLastCalledWith('track-1', 0.75, true, unrecorded);
            });
            expect(logged).toHaveBeenCalledTimes(1);
        });

        it('leaves a saved level above the travel alone until the control is moved down or reset', () => {
            render(<TrackLevelSection track={{ ...mockTrack, gain: 2.5 }} />);
            const control = gainControl();
            expect(control).toHaveAttribute('aria-valuetext', '8.0 dB');

            fireEvent.pointerDown(control, { button: 0, pointerId: 1, clientY: 100 });
            lift(control);
            drag(control, 60);
            lift(control);
            fireEvent.keyDown(control, { key: 'ArrowUp' });
            fireEvent.keyDown(control, { key: 'End' });
            fireEvent.keyDown(control, { key: 'Enter' });
            fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
            expect(mockExecuteAppAction).not.toHaveBeenCalled();

            fireEvent.keyDown(control, { key: 'Delete' });
            expect(mockExecuteAppAction).toHaveBeenCalledWith(gainWrite(1, 2.5));
        });
    });

    describe('pan gestures', () => {
        it('previews a drag on the engine and writes it once on release', () => {
            render(<TrackLevelSection track={mockTrack} />);
            const control = panControl();

            drag(control, 80);
            expect(mockSetTrackPan).toHaveBeenLastCalledWith('track-1', 20, true);
            expect(mockExecuteAppAction).not.toHaveBeenCalled();

            lift(control);
            expect(mockExecuteAppAction).toHaveBeenCalledTimes(1);
            expect(mockExecuteAppAction).toHaveBeenCalledWith(panWrite(20));
            expect(mockSetTrackPan).not.toHaveBeenCalledWith('track-1', 20, false);
        });

        it('steps one on an arrow key, through executeAppAction so undo can restore it', () => {
            render(<TrackLevelSection track={mockTrack} />);

            fireEvent.keyDown(panControl(), { key: 'ArrowRight' });

            expect(mockExecuteAppAction).toHaveBeenCalledWith(panWrite(11));
        });

        it.each([
            ['C', 0],
            ['c', 0],
            ['L10', -10],
            ['r 25', 25],
            ['-25', -25],
            ['+25', 25],
            ['L80', -50],
        ])('writes typed %s as pan %s', (text, pan) => {
            render(<TrackLevelSection track={mockTrack} />);

            typeInto(panControl(), text);

            expect(mockExecuteAppAction).toHaveBeenCalledTimes(1);
            expect(mockExecuteAppAction).toHaveBeenCalledWith(panWrite(pan));
        });

        it.each(['R10', '10', 'left', 'L-10', ''])('writes nothing for the typed text "%s" at R10', (text) => {
            render(<TrackLevelSection track={mockTrack} />);

            typeInto(panControl(), text);

            expect(mockExecuteAppAction).not.toHaveBeenCalled();
        });

        it('restores the engine when the saved pan changes under a drag', () => {
            const view = render(<TrackLevelSection track={mockTrack} />);
            const control = panControl();
            drag(control, 80);

            view.rerender(<TrackLevelSection track={{ ...mockTrack, pan: -5 }} />);
            lift(control);

            expect(mockExecuteAppAction).not.toHaveBeenCalled();
            expect(mockSetTrackPan).toHaveBeenLastCalledWith('track-1', -5, true, unrecorded);
        });
    });

    describe('touch automation', () => {
        it('disarms Touch recording on pointerup even when the gesture never committed', () => {
            render(<TrackLevelSection track={{ ...mockTrack, automationMode: 'touch' }} />);

            fireEvent.pointerUp(screen.getByTestId('inspector-track-gain-release'));
            expect(mockReleaseTouchAutomation).toHaveBeenCalledWith('track-1', 'gain');
            fireEvent.pointerUp(screen.getByTestId('inspector-track-pan'));
            expect(mockReleaseTouchAutomation).toHaveBeenCalledWith('track-1', 'pan');
            expect(mockExecuteAppAction).not.toHaveBeenCalled();
        });

        it('disarms Touch recording on keyup even when the key changed nothing', () => {
            render(<TrackLevelSection track={{ ...mockTrack, automationMode: 'touch' }} />);

            fireEvent.keyUp(gainControl(), { key: 'ArrowUp' });
            expect(mockReleaseTouchAutomation).toHaveBeenCalledWith('track-1', 'gain');
            fireEvent.keyUp(panControl(), { key: 'ArrowRight' });
            expect(mockReleaseTouchAutomation).toHaveBeenCalledWith('track-1', 'pan');
            expect(mockExecuteAppAction).not.toHaveBeenCalled();
        });
    });

    describe('a VCA', () => {
        const vca: Track = { ...mockTrack, kind: 'vca' };

        it('shows its level readout with a slider under it, and no pan', () => {
            render(<TrackLevelSection track={vca} />);

            expect(screen.getByText('Level')).toBeInTheDocument();
            expect(vcaControl()).toHaveAttribute('aria-valuetext', '-2.5 dB');
            expect(vcaSlider()).toHaveAttribute('aria-valuetext', '-2.5 dB');
            expect(screen.queryByRole('spinbutton', { name: 'Test Track pan' })).not.toBeInTheDocument();
            expect(screen.queryByText('Pan')).not.toBeInTheDocument();
            expect(vcaControl()).toHaveAccessibleDescription(/MIDI Learn menu/);
            expect(vcaSlider()).toHaveAccessibleDescription(/MIDI Learn menu/);
        });

        it('offers gain MIDI Learn from the slider too, by right-click and by the context-menu key', () => {
            render(<TrackLevelSection track={vca} />);

            fireEvent.contextMenu(vcaSlider());
            fireEvent.click(screen.getByRole('menuitem', { name: 'MIDI Learn' }));
            expect(midiLearnStore.value?.learningTarget).toEqual({ targetType: 'trackGain', trackId: 'track-1' });

            act(() => vcaSlider().focus());
            fireEvent.keyDown(vcaSlider(), { key: 'ContextMenu' });
            fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Stop MIDI Learn' }), { key: 'Escape' });
            expect(vcaSlider()).toHaveFocus();
            expect(mockExecuteAppAction).not.toHaveBeenCalled();
        });

        it('keeps a right press on the slider from moving the level', () => {
            render(<TrackLevelSection track={vca} />);
            const root = readSliderRoot();

            fireEvent.pointerDown(root, { pointerId: 1, button: 2, clientX: 70, clientY: 10 });
            fireEvent.pointerUp(root, { pointerId: 1, button: 2, clientX: 70, clientY: 10 });

            expect(mockSetTrackGain).not.toHaveBeenCalled();
            expect(mockExecuteAppAction).not.toHaveBeenCalled();
        });

        it('previews a slider drag and writes it once on release', () => {
            render(<TrackLevelSection track={vca} />);
            const root = readSliderRoot();

            fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: 70, clientY: 10 });
            expect(mockSetTrackGain).toHaveBeenLastCalledWith('track-1', 1, true);
            expect(vcaControl()).toHaveAttribute('aria-valuetext', '0.0 dB');
            fireEvent.pointerUp(root, { pointerId: 1, clientX: 70, clientY: 10 });

            expect(mockExecuteAppAction).toHaveBeenCalledTimes(1);
            expect(mockExecuteAppAction).toHaveBeenCalledWith(gainWrite(1));
        });

        it('lets the slider reach the fader ceiling', () => {
            render(<TrackLevelSection track={vca} />);

            fireEvent.keyDown(vcaSlider(), { key: 'End' });

            expect(mockExecuteAppAction).toHaveBeenCalledWith(gainWrite(FADER_MAX_GAIN));
        });

        it.each([
            { key: 'ArrowLeft', from: 68.5, to: 68 },
            { key: 'ArrowRight', from: 69, to: 69.5 },
        ])('steps a saved level at $from of the travel to $to on $key', ({ key, from, to }) => {
            const saved = positionToGain(from);
            render(<TrackLevelSection track={{ ...vca, gain: saved }} />);
            act(() => vcaSlider().focus());

            fireEvent.keyDown(vcaSlider(), { key });

            expect(mockExecuteAppAction).toHaveBeenCalledExactlyOnceWith(gainWrite(positionToGain(to), saved));
        });

        it('writes nothing for a slider drag that leaves a level above the travel and returns', () => {
            render(<TrackLevelSection track={{ ...vca, gain: 2.5 }} />);
            const root = readSliderRoot();

            fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: 100, clientY: 10 });
            fireEvent.pointerMove(root, { pointerId: 1, clientX: 50, clientY: 10 });
            fireEvent.pointerMove(root, { pointerId: 1, clientX: 100, clientY: 10 });
            fireEvent.pointerUp(root, { pointerId: 1, clientX: 100, clientY: 10 });
            fireEvent.lostPointerCapture(root, { pointerId: 1 });

            expect(mockExecuteAppAction).not.toHaveBeenCalled();
            expect(mockSetTrackGain).toHaveBeenLastCalledWith('track-1', 2.5, true, unrecorded);
        });

        it('disarms Touch recording on pointerup on the slider when nothing moved', () => {
            render(<TrackLevelSection track={{ ...vca, automationMode: 'touch' }} />);

            fireEvent.pointerUp(vcaSlider(), { pointerId: 1 });

            expect(mockReleaseTouchAutomation).toHaveBeenCalledWith('track-1', 'gain');
            expect(mockExecuteAppAction).not.toHaveBeenCalled();
        });

        it('disarms Touch recording on keyup on the slider when the key changed nothing', () => {
            render(<TrackLevelSection track={{ ...vca, automationMode: 'touch' }} />);

            fireEvent.keyUp(vcaSlider(), { key: 'ArrowUp' });

            expect(mockReleaseTouchAutomation).toHaveBeenCalledWith('track-1', 'gain');
            expect(mockExecuteAppAction).not.toHaveBeenCalled();
        });

        it.each(['Delete', 'Backspace'])('keeps %s on the slider from the app’s own Delete', (key) => {
            const appKeyDown = vi.fn();
            window.addEventListener('keydown', appKeyDown);
            onTestFinished(() => window.removeEventListener('keydown', appKeyDown));
            render(<TrackLevelSection track={vca} />);

            expect(fireEvent.keyDown(vcaSlider(), { key })).toBe(false);

            expect(appKeyDown).not.toHaveBeenCalled();
            expect(mockExecuteAppAction).not.toHaveBeenCalled();
        });

        it('shows the Tracks member count readout for a VCA and omits it for audio and bus tracks', () => {
            const kick = { ...mockTrack, id: 'kick', name: 'Kick', vcaGroupId: vca.id };
            const clap = { ...mockTrack, id: 'clap', name: 'Clap', vcaGroupId: vca.id };
            const other = { ...mockTrack, id: 'other', name: 'Other', vcaGroupId: null };
            trackStore.set({ tracks: [vca, kick, clap, other], selectedTrackId: vca.id, ghostClips: [] });

            const view = render(<TrackLevelSection track={vca} />);
            expect(screen.getByText('Tracks')).toBeInTheDocument();
            expect(screen.getByText('2')).toBeInTheDocument();

            view.rerender(<TrackLevelSection track={mockTrack} />);
            expect(screen.queryByText('Tracks')).not.toBeInTheDocument();

            view.rerender(<TrackLevelSection track={{ ...mockTrack, id: 'bus-1', kind: 'bus' }} />);
            expect(screen.queryByText('Tracks')).not.toBeInTheDocument();
        });

        it('keeps the slider’s own typed entry, which would read raw travel, shut', () => {
            render(<TrackLevelSection track={vca} />);

            fireEvent.doubleClick(vcaSlider());

            expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        });
    });
});
