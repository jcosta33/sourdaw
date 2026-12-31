import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { clipSelectionStore, defaultClipSelectionState } from '#/modules/Arrangement/stores';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { setCommandEventBus } from '#/modules/Command/useCases';
import { useGlobalKeyboardShortcuts } from '#/modules/CommandInterface/presentations/views';
import { shortcutStore } from '#/modules/CommandInterface/stores';
import { defaultProjectStoreState, projectLoadFailureStore, projectStore } from '#/modules/Project/stores';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { stylesheetRules } from '#/styles/testing/mainStylesheetRules';

import { type PadState, type Pattern, type Step } from '../../../models/ToasterKit';
import { StepSequencer } from '../StepSequencer';

function makePad(index: number): PadState {
    return {
        id: index,
        name: `P${index}`,
        color: '#e06060',
        engineType: 'kick-808',
        chokeGroup: 0,
        midiNote: 36 + index,
        volume: 0.8,
        pan: 0,
        muted: false,
        soloed: false,
        tune: 0,
        decay: 0.5,
        tone: 0.5,
        drive: 0,
        filterCutoff: 20000,
        filterResonance: 1,
        sendReverb: 0,
        sendDelay: 0,
        engineParams: {},
    };
}

const baseStep: Step = {
    active: false,
    velocity: 0.8,
    probability: 1,
    microTiming: 0,
    retriggerCount: 0,
    condition: 'always',
    paramLocks: {},
};

function makePattern(numPads: number, steps: number): Pattern {
    return {
        id: 'pat1',
        name: 'A',
        stepsPerBar: steps,
        bars: 1,
        tracks: Array.from({ length: numPads }, (_, padIndex) => ({
            padIndex,
            steps: Array.from({ length: steps }, () => ({ ...baseStep })),
        })),
    };
}

function renderSeq(
    overrides: {
        pattern?: Pattern;
        isPlaying?: boolean;
        currentStep?: number;
        onToggleStep?: (p: number, s: number) => void;
        onSetVelocity?: (p: number, s: number, v: number) => void;
    } = {}
) {
    const pads = Array.from({ length: 2 }, (_, index) => makePad(index));
    const pattern = overrides.pattern ?? makePattern(2, 4);
    render(
        <StepSequencer
            pattern={pattern}
            pads={pads}
            currentStep={overrides.currentStep ?? 0}
            isPlaying={overrides.isPlaying ?? false}
            onToggleStep={overrides.onToggleStep ?? (() => undefined)}
            onSetVelocity={overrides.onSetVelocity ?? (() => undefined)}
        />
    );
}

describe('StepSequencer', () => {
    it('should render', () => {
        renderSeq();
        expect(screen.getByText('P0')).toBeTruthy();
    });

    it('draws a row saved with a former colour in its replacement', () => {
        render(
            <StepSequencer
                pattern={makePattern(1, 4)}
                pads={[{ ...makePad(0), color: '#E06060' }]}
                currentStep={0}
                isPlaying={false}
                onToggleStep={() => undefined}
                onSetVelocity={() => undefined}
            />
        );

        const row = screen.getByText('P0').closest<HTMLElement>('.pad-tint');
        expect(row?.style.getPropertyValue('--pad')).toBe('#9d3c38');
    });

    it('should expose each step as a checkbox reflecting its active state', () => {
        const pads = [makePad(0)];
        const pattern = makePattern(1, 4);
        const firstTrack = pattern.tracks[0];
        if (!firstTrack) {
            throw new Error('Expected a seeded pattern track');
        }
        firstTrack.steps[0] = { ...baseStep, active: true, velocity: 0.5 };

        render(
            <StepSequencer
                pattern={pattern}
                pads={pads}
                currentStep={0}
                isPlaying={false}
                onToggleStep={vi.fn()}
                onSetVelocity={vi.fn()}
            />
        );

        const cells = screen.getAllByRole('checkbox');
        expect(cells).toHaveLength(4);
        expect(cells[0]).toHaveAttribute('aria-checked', 'true');
        expect(cells[0]).toHaveAccessibleName(/p0 step 1, on, velocity 50%/i);
        expect(cells[1]).toHaveAttribute('aria-checked', 'false');
        expect(cells[1]).toHaveAccessibleName(/p0 step 2, off/i);
    });

    it('should toggle a step from the keyboard via Enter and Space', () => {
        const onToggleStep = vi.fn();
        const pads = [makePad(0)];
        const pattern = makePattern(1, 4);

        render(
            <StepSequencer
                pattern={pattern}
                pads={pads}
                currentStep={0}
                isPlaying={false}
                onToggleStep={onToggleStep}
                onSetVelocity={vi.fn()}
            />
        );

        const cells = screen.getAllByRole('checkbox');
        fireEvent.keyDown(cells[2]!, { key: 'Enter' });
        expect(onToggleStep).toHaveBeenCalledWith(0, 2);

        onToggleStep.mockClear();
        fireEvent.keyDown(cells[1]!, { key: ' ' });
        expect(onToggleStep).toHaveBeenCalledWith(0, 1);
    });

    it('keeps a forced-colours foot on the ruler step being played only', () => {
        renderSeq({ isPlaying: true, currentStep: 1 });

        const shipped = stylesheetRules();
        const conditional = ['@media (forced-colors: active)'];
        const marked = '.toaster-ruler-step[data-current]';
        expect(shipped).toContainEqual({
            selector: marked,
            conditional,
            declarations: [{ property: 'position', value: 'relative' }],
        });
        expect(shipped).toContainEqual({
            selector: `${marked}::after`,
            conditional,
            declarations: expect.arrayContaining([
                { property: 'content', value: "''" },
                { property: 'position', value: 'absolute' },
                { property: 'bottom', value: '0' },
                { property: 'height', value: '3px' },
                { property: 'background-color', value: 'Highlight' },
            ]),
        });
        expect(screen.getByTestId('toaster-ruler-step-1').matches(marked)).toBe(true);
        expect(screen.getByTestId('toaster-ruler-step-2').matches(marked)).toBe(false);
    });

    it('should surface the Alt-drag velocity gesture and the L key in the per-cell tooltip', () => {
        renderSeq();
        const cell = screen.getAllByRole('checkbox')[0];
        expect(cell?.getAttribute('title')).toMatch(/alt-drag/i);
        expect(cell?.getAttribute('title')).toContain('press L ');
    });
});

describe('StepSequencer — velocity aria-label', () => {
    it('includes velocity percentage in aria-label when step is active', () => {
        const pads = [makePad(0)];
        const pattern = makePattern(1, 2);
        pattern.tracks[0]!.steps[0] = { ...baseStep, active: true, velocity: 0.75 };

        render(
            <StepSequencer
                pattern={pattern}
                pads={pads}
                currentStep={0}
                isPlaying={false}
                onToggleStep={vi.fn()}
                onSetVelocity={vi.fn()}
            />
        );

        const cells = screen.getAllByRole('checkbox');
        expect(cells[0]).toHaveAccessibleName(/velocity 75%/i);
    });
});

describe('StepSequencer — pointer interaction', () => {
    it('fires onToggleStep when a step cell is clicked (no alt)', () => {
        const onToggleStep = vi.fn();
        const pads = [makePad(0)];
        const pattern = makePattern(1, 2);
        render(
            <StepSequencer
                pattern={pattern}
                pads={pads}
                currentStep={0}
                isPlaying={false}
                onToggleStep={onToggleStep}
                onSetVelocity={vi.fn()}
            />
        );
        const cell = screen.getAllByRole('checkbox')[0]!;
        fireEvent.pointerDown(cell, { clientY: 50, pointerId: 1, altKey: false });
        expect(onToggleStep).toHaveBeenCalledWith(0, 0);
    });

    it('ignores non-primary pointerdown events (e.g. right-click) so steps are not toggled', () => {
        const onToggleStep = vi.fn();
        const pads = [makePad(0)];
        const pattern = makePattern(1, 2);
        render(
            <StepSequencer
                pattern={pattern}
                pads={pads}
                currentStep={0}
                isPlaying={false}
                onToggleStep={onToggleStep}
                onSetVelocity={vi.fn()}
            />
        );
        const cell = screen.getAllByRole('checkbox')[0]!;
        fireEvent.pointerDown(cell, { button: 2 });
        expect(onToggleStep).not.toHaveBeenCalled();
    });

    it('fires onSetVelocity on alt-drag pointer move', () => {
        const onSetVelocity = vi.fn();
        const pads = [makePad(0)];
        const pattern = makePattern(1, 2);
        render(
            <StepSequencer
                pattern={pattern}
                pads={pads}
                currentStep={0}
                isPlaying={false}
                onToggleStep={vi.fn()}
                onSetVelocity={onSetVelocity}
            />
        );
        const cell = screen.getAllByRole('checkbox')[1]!;
        fireEvent.pointerDown(cell, { clientY: 50, pointerId: 1, altKey: true });
        fireEvent.pointerMove(cell.parentElement!, { clientY: 0, pointerId: 1 });
        expect(onSetVelocity).toHaveBeenCalledTimes(1);
        const [padIdx, stepIdx, velocity] = onSetVelocity.mock.calls[0]!;
        expect(padIdx).toBe(0);
        expect(stepIdx).toBe(1);
        expect(velocity).toBeGreaterThan(0.5);
    });

    it('adjusts the existing step velocity during an alt-drag', () => {
        const onSetVelocity = vi.fn();
        const pattern = makePattern(1, 2);
        pattern.tracks[0]!.steps[1] = { ...baseStep, active: true, velocity: 0.75 };
        render(
            <StepSequencer
                pattern={pattern}
                pads={[makePad(0)]}
                currentStep={0}
                isPlaying={false}
                onToggleStep={vi.fn()}
                onSetVelocity={onSetVelocity}
            />
        );

        const cell = screen.getAllByRole('checkbox')[1]!;
        fireEvent.pointerDown(cell, { clientY: 50, pointerId: 1, altKey: true });
        fireEvent.pointerMove(cell.parentElement!, { clientY: 40, pointerId: 1 });
        expect(onSetVelocity).toHaveBeenLastCalledWith(0, 1, 0.85);
        fireEvent.pointerMove(cell.parentElement!, { clientY: 100, pointerId: 1 });
        expect(onSetVelocity).toHaveBeenLastCalledWith(0, 1, 0.25);
        fireEvent.pointerMove(cell.parentElement!, { clientY: 0, pointerId: 1 });
        expect(onSetVelocity).toHaveBeenLastCalledWith(0, 1, 1);
        fireEvent.pointerMove(cell.parentElement!, { clientY: 150, pointerId: 1 });
        expect(onSetVelocity).toHaveBeenLastCalledWith(0, 1, 0.05);
    });
});

function queryStepCard(): HTMLElement | null {
    return screen.queryByRole('menu', { name: 'Step Settings' });
}

function getCardChoice(group: string, choice: string): HTMLElement {
    return within(screen.getByRole('group', { name: group })).getByRole('menuitemradio', { name: choice });
}

function GlobalShortcuts(): null {
    useGlobalKeyboardShortcuts();
    return null;
}

describe('StepSequencer keyboard shortcuts', () => {
    it('routes the focused step loop binding through the global shortcut to the transport', () => {
        const previousProject = projectStore.value;
        const previousSelection = clipSelectionStore.value;
        const previousTransport = transportStore.value;
        const previousShortcuts = shortcutStore.value;
        const previousFailure = projectLoadFailureStore.value;
        if (!previousProject || !previousSelection || !previousTransport || !previousShortcuts) {
            throw new Error('Expected initialized shortcut and project stores');
        }

        try {
            projectLoadFailureStore.set(null);
            projectStore.set({ ...defaultProjectStoreState, loading: false, initialized: true });
            clipSelectionStore.set({
                ...defaultClipSelectionState,
                marqueeSelection: { startBeat: 2, endBeat: 10, trackIds: ['t1'] },
            });
            transportStore.set({ ...defaultTransportState, loopStart: 0, loopEnd: 4, isLooping: false });
            shortcutStore.set({ ...previousShortcuts, customMappings: {} });
            setCommandEventBus({ emit: async () => {} });
            registerHandlerMap({
                togglePlayback: { undoable: false, execute: () => {}, describe: () => ({ label: 'Play' }) },
            });

            render(
                <div role="dialog" aria-modal="false" data-device-editor="">
                    <GlobalShortcuts />
                    <StepSequencer
                        pattern={makePattern(1, 4)}
                        pads={[makePad(0)]}
                        currentStep={0}
                        isPlaying={false}
                        onToggleStep={vi.fn()}
                        onSetVelocity={vi.fn()}
                        onSetSoundLock={vi.fn()}
                    />
                    <input aria-label="Device text" />
                    <div role="menu">
                        <button>Nested action</button>
                    </div>
                </div>
            );

            const cell = screen.getAllByRole('checkbox')[0]!;
            cell.focus();
            fireEvent.keyDown(cell, { key: 'l', ctrlKey: true });
            expect(transportStore.value).toMatchObject({ loopStart: 2, loopEnd: 10, isLooping: true });
            expect(screen.queryByRole('menu', { name: 'Step Settings' })).toBeNull();

            transportStore.set({ ...defaultTransportState, loopStart: 0, loopEnd: 4, isLooping: false });
            shortcutStore.set({
                ...previousShortcuts,
                customMappings: { 'arrangement.loopFromSelection': ['F7'] },
            });
            fireEvent.keyDown(cell, { key: 'l', ctrlKey: true });
            expect(transportStore.value).toMatchObject({ loopStart: 0, loopEnd: 4, isLooping: false });
            fireEvent.keyDown(cell, { key: 'F7' });
            expect(transportStore.value).toMatchObject({ loopStart: 2, loopEnd: 10, isLooping: true });

            transportStore.set({ ...defaultTransportState, loopStart: 0, loopEnd: 4, isLooping: false });
            const input = screen.getByRole('textbox');
            input.focus();
            fireEvent.keyDown(input, { key: 'l', metaKey: true });
            const nested = screen.getByRole('button', { name: 'Nested action' });
            nested.focus();
            fireEvent.keyDown(nested, { key: 'l', metaKey: true });
            expect(transportStore.value).toMatchObject({ loopStart: 0, loopEnd: 4, isLooping: false });

            cell.focus();
            fireEvent.keyDown(cell, { key: 'l' });
            expect(screen.getByRole('menu', { name: 'Step Settings' })).toBeTruthy();
        } finally {
            clearHandlerRegistry();
            projectStore.set(previousProject);
            projectLoadFailureStore.set(previousFailure);
            clipSelectionStore.set(previousSelection);
            transportStore.set(previousTransport);
            shortcutStore.set(previousShortcuts);
        }
    });

    it('keeps plain L for sound locks and lets modified L reach the global shortcut', () => {
        const onKeyDown = vi.fn();
        render(
            <div onKeyDown={onKeyDown}>
                <StepSequencer
                    pattern={makePattern(1, 4)}
                    pads={[makePad(0)]}
                    currentStep={0}
                    isPlaying={false}
                    onToggleStep={vi.fn()}
                    onSetVelocity={vi.fn()}
                    onSetSoundLock={vi.fn()}
                />
            </div>
        );

        const cell = screen.getAllByRole('checkbox')[0]!;
        cell.focus();
        fireEvent.keyDown(cell, { key: 'l', metaKey: true });
        fireEvent.keyDown(cell, { key: 'l', ctrlKey: true });
        expect(onKeyDown).toHaveBeenCalledTimes(2);
        expect(screen.queryByRole('menu', { name: 'Step Settings' })).toBeNull();

        fireEvent.keyDown(cell, { key: 'l' });
        const settings = screen.getByRole('menu', { name: 'Step Settings' });
        expect(within(settings).getByText('Sound')).toBeTruthy();
        expect(onKeyDown).toHaveBeenCalledTimes(3);
    });
});
function queryStepCard(): HTMLElement | null {
    return screen.queryByRole('menu', { name: 'Step Settings' });
}

function getCardChoice(group: string, choice: string): HTMLElement {
    return within(screen.getByRole('group', { name: group })).getByRole('menuitemradio', { name: choice });
}

describe('StepSequencer — sound locks', () => {
    it('renders sound lock badge and accessible name with ", sound lock kick-808" when step has soundLock', () => {
        const pads = [makePad(0)];
        const pattern = makePattern(1, 4);
        pattern.tracks[0]!.steps[0] = { ...baseStep, active: true, soundLock: 'kick-808' };

        render(
            <StepSequencer
                pattern={pattern}
                pads={pads}
                currentStep={0}
                isPlaying={false}
                onToggleStep={vi.fn()}
                onSetVelocity={vi.fn()}
            />
        );

        const cell = screen.getAllByRole('checkbox')[0]!;
        expect(cell).toHaveAccessibleName(/sound lock kick-808/i);
        const badge = screen.getByTestId('toaster-step-soundlock-0-0');
        expect(badge).toHaveTextContent('kick');
    });

    it.each([
        ['hihat-closed', 'Closed hat'],
        ['fm-kick', 'FM kick'],
    ])('opens the sound lock menu on right-click and sets %s when selected', (engine, choice) => {
        const onSetSoundLock = vi.fn();
        const onToggleStep = vi.fn();
        const pads = [makePad(0)];
        const pattern = makePattern(1, 4);

        render(
            <StepSequencer
                pattern={pattern}
                pads={pads}
                currentStep={0}
                isPlaying={false}
                onToggleStep={onToggleStep}
                onSetVelocity={vi.fn()}
                onSetSoundLock={onSetSoundLock}
            />
        );

        const cell = screen.getAllByRole('checkbox')[1]!;
        fireEvent.pointerDown(cell, { button: 2 });
        fireEvent.contextMenu(cell, { clientX: 120, clientY: 240 });

        expect(onToggleStep).not.toHaveBeenCalled();
        expect(screen.getByRole('group', { name: 'Sound' })).toBeInTheDocument();
        fireEvent.click(getCardChoice('Sound', choice));

        expect(onSetSoundLock).toHaveBeenCalledWith(0, 1, engine);
        expect(queryStepCard()).not.toBeInTheDocument();
    });

    it('offers all four modal locks when the kit opts into named modal voicing', () => {
        const onSetSoundLock = vi.fn();
        render(
            <StepSequencer
                pattern={makePattern(1, 4)}
                pads={[makePad(0)]}
                modalVoicing="named"
                currentStep={0}
                isPlaying={false}
                onToggleStep={vi.fn()}
                onSetVelocity={vi.fn()}
                onSetSoundLock={onSetSoundLock}
            />
        );

        fireEvent.contextMenu(screen.getAllByRole('checkbox')[1]!);
        for (const name of ['Tabla', 'Bongo', 'Woodblock', 'Metal']) {
            expect(getCardChoice('Sound', name)).toBeInTheDocument();
        }
        fireEvent.click(getCardChoice('Sound', 'Metal'));

        expect(onSetSoundLock).toHaveBeenCalledWith(0, 1, 'modal-metal');
    });

    it('keeps legacy choices and can clear a saved modal lock', () => {
        const onSetSoundLock = vi.fn();
        const pads = [makePad(0)];
        const pattern = makePattern(1, 4);
        pattern.tracks[0]!.steps[2] = { ...baseStep, active: true, soundLock: 'modal-metal' };

        render(
            <StepSequencer
                pattern={pattern}
                pads={pads}
                currentStep={0}
                isPlaying={false}
                onToggleStep={vi.fn()}
                onSetVelocity={vi.fn()}
                onSetSoundLock={onSetSoundLock}
            />
        );

        const cell = screen.getAllByRole('checkbox')[2]!;
        fireEvent.contextMenu(cell, { clientX: 100, clientY: 200 });

        expect(cell).toHaveAccessibleName(/sound lock modal-metal/i);
        expect(
            screen.queryByRole('menuitemradio', { name: /^(Tabla|Bongo|Woodblock|Metal)$/ })
        ).not.toBeInTheDocument();
        expect(getCardChoice('Sound Metal', 'Snare 808')).toBeInTheDocument();
        fireEvent.click(getCardChoice('Sound Metal', "Pad's own"));

        expect(onSetSoundLock).toHaveBeenCalledWith(0, 2, null);
        expect(queryStepCard()).not.toBeInTheDocument();
    });

    it('opens sound lock menu via keyboard ("l" or "L")', () => {
        const onSetSoundLock = vi.fn();
        const pads = [makePad(0)];
        const pattern = makePattern(1, 4);

        render(
            <StepSequencer
                pattern={pattern}
                pads={pads}
                currentStep={0}
                isPlaying={false}
                onToggleStep={vi.fn()}
                onSetVelocity={vi.fn()}
                onSetSoundLock={onSetSoundLock}
            />
        );

        const cell = screen.getAllByRole('checkbox')[0]!;
        fireEvent.keyDown(cell, { key: 'l' });

        expect(screen.getByRole('group', { name: 'Sound' })).toBeInTheDocument();
        fireEvent.click(getCardChoice('Sound', 'Cowbell'));
        expect(onSetSoundLock).toHaveBeenCalledWith(0, 0, 'cowbell');

        onSetSoundLock.mockClear();
        fireEvent.keyDown(cell, { key: 'L' });
        expect(screen.getByRole('group', { name: 'Sound' })).toBeInTheDocument();
    });

    it('renders condition badge and accessible name with ratchet and condition', () => {
        const pads = [makePad(0)];
        const pattern = makePattern(1, 4);
        pattern.tracks[0]!.steps[1] = {
            ...baseStep,
            active: true,
            velocity: 0.75,
            retriggerCount: 2,
            condition: 'fill',
        };
        pattern.tracks[0]!.steps[2] = {
            ...baseStep,
            active: true,
            velocity: 0.8,
            retriggerCount: 0,
            condition: 'always',
        };

        render(
            <StepSequencer
                pattern={pattern}
                pads={pads}
                currentStep={0}
                isPlaying={false}
                onToggleStep={vi.fn()}
                onSetVelocity={vi.fn()}
            />
        );

        const cellWithCondition = screen.getAllByRole('checkbox')[1]!;
        expect(cellWithCondition).toHaveAccessibleName(/ratchet 3x, condition fill/i);
        expect(cellWithCondition).toHaveTextContent('3×');

        const conditionBadge = screen.getByTestId('toaster-step-condition-0-1');
        expect(conditionBadge).toBeInTheDocument();
        expect(conditionBadge).toHaveTextContent(/^F$/);

        const normalCell = screen.getAllByRole('checkbox')[2]!;
        expect(normalCell).not.toHaveAccessibleName(/ratchet/i);
        expect(normalCell).not.toHaveAccessibleName(/condition/i);
        expect(screen.queryByTestId('toaster-step-condition-0-2')).not.toBeInTheDocument();
    });

    it('renders both soundLock and condition badges in their respective positions when both are present', () => {
        const pads = [makePad(0)];
        const pattern = makePattern(1, 4);
        pattern.tracks[0]!.steps[1] = {
            ...baseStep,
            active: true,
            velocity: 0.8,
            soundLock: 'snare-808',
            condition: 'fill',
        };

        render(
            <StepSequencer
                pattern={pattern}
                pads={pads}
                currentStep={0}
                isPlaying={false}
                onToggleStep={vi.fn()}
                onSetVelocity={vi.fn()}
            />
        );

        const soundLockBadge = screen.getByTestId('toaster-step-soundlock-0-1');
        const conditionBadge = screen.getByTestId('toaster-step-condition-0-1');

        expect(soundLockBadge).toBeInTheDocument();
        expect(soundLockBadge).toHaveTextContent('snare');
        expect(soundLockBadge.className).toContain('bottom-0.5');

        expect(conditionBadge).toBeInTheDocument();
        expect(conditionBadge).toHaveTextContent('fill');
        expect(conditionBadge.className).toContain('top-0.5');
        expect(conditionBadge.className).toContain('right-1');
    });

    it('opens context menu and invokes onSetRetrigger when a ratchet option is selected', () => {
        const onSetRetrigger = vi.fn();
        const pads = [makePad(0)];
        const pattern = makePattern(1, 4);
        pattern.tracks[0]!.steps[1] = {
            ...baseStep,
            active: true,
            retriggerCount: 0,
        };

        render(
            <StepSequencer
                pattern={pattern}
                pads={pads}
                currentStep={0}
                isPlaying={false}
                onToggleStep={vi.fn()}
                onSetVelocity={vi.fn()}
                onSetRetrigger={onSetRetrigger}
            />
        );

        const cell = screen.getAllByRole('checkbox')[1]!;
        fireEvent.contextMenu(cell, { clientX: 100, clientY: 200 });

        expect(screen.getByRole('group', { name: 'Repeat' })).toBeInTheDocument();
        fireEvent.click(getCardChoice('Repeat', '2×'));

        expect(onSetRetrigger).toHaveBeenCalledTimes(1);
        expect(onSetRetrigger).toHaveBeenCalledWith(0, 1, 1);
        expect(queryStepCard()).not.toBeInTheDocument();
    });

    it('opens context menu and invokes onSetCondition when a condition option is selected', () => {
        const onSetCondition = vi.fn();
        const pads = [makePad(0)];
        const pattern = makePattern(1, 4);
        pattern.tracks[0]!.steps[1] = {
            ...baseStep,
            active: true,
            condition: 'always',
        };

        render(
            <StepSequencer
                pattern={pattern}
                pads={pads}
                currentStep={0}
                isPlaying={false}
                onToggleStep={vi.fn()}
                onSetVelocity={vi.fn()}
                onSetCondition={onSetCondition}
            />
        );

        const cell = screen.getAllByRole('checkbox')[1]!;
        fireEvent.contextMenu(cell, { clientX: 100, clientY: 200 });

        expect(screen.getByRole('group', { name: 'Plays' })).toBeInTheDocument();
        fireEvent.click(getCardChoice('Plays', 'Fill'));

        expect(onSetCondition).toHaveBeenCalledTimes(1);
        expect(onSetCondition).toHaveBeenCalledWith(0, 1, 'fill');
        expect(queryStepCard()).not.toBeInTheDocument();
    });

    it('includes probability in aria-label when step has probability < 1', () => {
        const pads = [makePad(0)];
        const pattern = makePattern(1, 2);
        pattern.tracks[0]!.steps[0] = { ...baseStep, active: true, velocity: 0.8, probability: 0.75 };
        pattern.tracks[0]!.steps[1] = { ...baseStep, active: true, velocity: 0.8, probability: 1 };

        render(
            <StepSequencer
                pattern={pattern}
                pads={pads}
                currentStep={0}
                isPlaying={false}
                onToggleStep={vi.fn()}
                onSetVelocity={vi.fn()}
            />
        );

        const cells = screen.getAllByRole('checkbox');
        expect(cells[0]).toHaveAccessibleName(/probability 75%/i);
        expect(cells[1]).not.toHaveAccessibleName(/probability/i);
    });

    it('opens context menu and invokes onSetProbability when a probability option is selected', () => {
        const onSetProbability = vi.fn();
        const pads = [makePad(0)];
        const pattern = makePattern(1, 4);
        pattern.tracks[0]!.steps[1] = {
            ...baseStep,
            active: true,
            probability: 1,
        };

        render(
            <StepSequencer
                pattern={pattern}
                pads={pads}
                currentStep={0}
                isPlaying={false}
                onToggleStep={vi.fn()}
                onSetVelocity={vi.fn()}
                onSetProbability={onSetProbability}
            />
        );

        const cell = screen.getAllByRole('checkbox')[1]!;
        fireEvent.contextMenu(cell, { clientX: 100, clientY: 200 });

        expect(screen.getByRole('group', { name: 'Chance' })).toBeInTheDocument();
        fireEvent.click(getCardChoice('Chance', '50%'));

        expect(onSetProbability).toHaveBeenCalledTimes(1);
        expect(onSetProbability).toHaveBeenCalledWith(0, 1, 0.5);
        expect(queryStepCard()).not.toBeInTheDocument();
    });

    it('includes micro-timing nudge in aria-label when step has microTiming !== 0 and omits it when microTiming === 0', () => {
        const pads = [makePad(0)];
        const pattern = makePattern(1, 3);
        pattern.tracks[0]!.steps[0] = { ...baseStep, active: true, velocity: 0.8, microTiming: 0.1 };
        pattern.tracks[0]!.steps[1] = { ...baseStep, active: true, velocity: 0.8, microTiming: -0.25 };
        pattern.tracks[0]!.steps[2] = { ...baseStep, active: true, velocity: 0.8, microTiming: 0 };

        render(
            <StepSequencer
                pattern={pattern}
                pads={pads}
                currentStep={0}
                isPlaying={false}
                onToggleStep={vi.fn()}
                onSetVelocity={vi.fn()}
            />
        );

        const cells = screen.getAllByRole('checkbox');
        expect(cells[0]).toHaveAccessibleName(/nudge 10%/i);
        expect(cells[1]).toHaveAccessibleName(/nudge -25%/i);
        expect(cells[2]).not.toHaveAccessibleName(/nudge/i);
    });

    it('opens context menu, renders Micro-timing section, and invokes onSetMicroTiming when an option is selected', () => {
        const onSetMicroTiming = vi.fn();
        const pads = [makePad(0)];
        const pattern = makePattern(1, 4);
        pattern.tracks[0]!.steps[1] = {
            ...baseStep,
            active: true,
            microTiming: 0,
        };

        render(
            <StepSequencer
                pattern={pattern}
                pads={pads}
                currentStep={0}
                isPlaying={false}
                onToggleStep={vi.fn()}
                onSetVelocity={vi.fn()}
                onSetMicroTiming={onSetMicroTiming}
            />
        );

        const cell = screen.getAllByRole('checkbox')[1]!;
        fireEvent.contextMenu(cell, { clientX: 100, clientY: 200 });

        expect(screen.getByRole('group', { name: 'Timing' })).toBeInTheDocument();
        fireEvent.click(getCardChoice('Timing', '+25%'));

        expect(onSetMicroTiming).toHaveBeenCalledTimes(1);
        expect(onSetMicroTiming).toHaveBeenCalledWith(0, 1, 0.25);
        expect(queryStepCard()).not.toBeInTheDocument();
    });
});

describe('StepSequencer — beat ruler, sticky header, and playback cursor', () => {
    it('renders 16 step numbers and quarter-note beat-start markers', () => {
        const pads = [makePad(0), makePad(1)];
        const pattern = makePattern(2, 16);

        render(
            <StepSequencer
                pattern={pattern}
                pads={pads}
                currentStep={0}
                isPlaying={false}
                onToggleStep={vi.fn()}
                onSetVelocity={vi.fn()}
            />
        );

        const ruler = screen.getByTestId('toaster-step-ruler');
        expect(ruler).toBeInTheDocument();

        for (let stepIndex = 0; stepIndex < 16; stepIndex += 1) {
            const rulerStep = screen.getByTestId(`toaster-ruler-step-${stepIndex}`);
            expect(rulerStep).toHaveTextContent(new RegExp(`^${stepIndex + 1}$`));
        }

        const beatStarts = [0, 4, 8, 12];
        for (const stepIndex of beatStarts) {
            const rulerStep = screen.getByTestId(`toaster-ruler-step-${stepIndex}`);
            expect(rulerStep).toHaveAttribute('data-beat-start', 'true');
        }

        const nonBeatStarts = [1, 2, 3, 5, 6, 7, 9, 10, 11, 13, 14, 15];
        for (const stepIndex of nonBeatStarts) {
            expect(screen.getByTestId(`toaster-ruler-step-${stepIndex}`)).not.toHaveAttribute('data-beat-start');
        }
    });

    it('numbers the steps of a multi-bar pattern straight through', () => {
        const pads = [makePad(0)];
        const pattern: Pattern = {
            id: 'pat-multi',
            name: 'Multi',
            stepsPerBar: 16,
            bars: 2,
            tracks: [
                {
                    padIndex: 0,
                    steps: Array.from({ length: 32 }, () => baseStep),
                },
            ],
        };

        render(
            <StepSequencer
                pattern={pattern}
                pads={pads}
                currentStep={0}
                isPlaying={false}
                onToggleStep={vi.fn()}
                onSetVelocity={vi.fn()}
            />
        );

        for (let stepIndex = 0; stepIndex < 32; stepIndex += 1) {
            const rulerStep = screen.getByTestId(`toaster-ruler-step-${stepIndex}`);
            expect(rulerStep).toHaveTextContent(new RegExp(`^${stepIndex + 1}$`));
        }
    });

    it('highlights the active playback cursor column across ruler, active, and inactive cells while playing', () => {
        const pads = [makePad(0), makePad(1)];
        const pattern = makePattern(2, 16);
        // A hit outside the playing column, which must not take the playing look.
        pattern.tracks[0]!.steps[0] = { ...baseStep, active: true, velocity: 0.85 };
        pattern.tracks[0]!.steps[12] = { ...baseStep, active: true, velocity: 0.85 };
        pattern.tracks[1]!.steps[12] = { ...baseStep, active: false };

        const { rerender } = render(
            <StepSequencer
                pattern={pattern}
                pads={pads}
                currentStep={12}
                isPlaying={true}
                onToggleStep={vi.fn()}
                onSetVelocity={vi.fn()}
            />
        );

        const activeRulerStep = screen.getByTestId('toaster-ruler-step-12');
        expect(activeRulerStep).toHaveAttribute('aria-current', 'step');
        expect(activeRulerStep).toHaveAttribute('data-current', 'true');

        const otherRulerStep = screen.getByTestId('toaster-ruler-step-0');
        expect(otherRulerStep).not.toHaveAttribute('aria-current');
        expect(otherRulerStep).not.toHaveAttribute('data-current');

        // The stylesheet draws the playing step from its attributes: the first row's hit takes a fill, the
        // second row's empty step an edge.
        const shipped = stylesheetRules();
        const playingLooks = [
            {
                selector: ".toaster-step[aria-checked='true'][data-current]",
                property: 'background',
                value: 'linear-gradient(180deg, var(--color-pad-step-now-top), var(--color-pad-step-now-bottom))',
            },
            {
                selector: '.toaster-step[data-current]',
                property: 'box-shadow',
                value: expect.stringContaining('inset 0 0 0 1px var(--color-pad-step-now-edge)'),
            },
        ];

        for (const [padIndex, { selector, property, value }] of playingLooks.entries()) {
            const cell = screen.getByTestId(`toaster-step-${padIndex}-12`);
            expect(cell).toHaveAttribute('data-current', 'true');
            expect(shipped).toContainEqual({
                selector,
                conditional: [],
                declarations: expect.arrayContaining([{ property, value }]),
            });
            expect(cell.matches(selector)).toBe(true);
            expect(screen.getByTestId(`toaster-step-${padIndex}-0`).matches(selector)).toBe(false);
        }

        rerender(
            <StepSequencer
                pattern={pattern}
                pads={pads}
                currentStep={12}
                isPlaying={false}
                onToggleStep={vi.fn()}
                onSetVelocity={vi.fn()}
            />
        );

        expect(document.querySelectorAll('[data-current="true"]')).toHaveLength(0);
        expect(document.querySelectorAll('[aria-current="step"]')).toHaveLength(0);
    });

    it('lights the playing step without a fade', () => {
        const pattern = makePattern(1, 4);
        pattern.tracks[0]!.steps[0] = { ...baseStep, active: true };

        renderSeq({ pattern, currentStep: 0, isPlaying: true });

        const cell = screen.getByTestId('toaster-step-0-0');
        expect(cell).toHaveAttribute('data-current', 'true');
        // The hit is the cell's own fill: the stylesheet draws it from these two, as strong as the velocity.
        expect(cell).toHaveAttribute('aria-checked', 'true');
        expect(cell.style.getPropertyValue('--pad-step-strength')).toBe('0.8');
        for (const part of [cell, ...cell.querySelectorAll('*')]) {
            expect(part.getAttribute('class')).not.toMatch(/\btransition|\banimate-/);
        }
    });

    it('keeps the ruler in the sticky header', () => {
        renderSeq({ pattern: makePattern(2, 16), currentStep: 3, isPlaying: false });

        const header = screen.getByTestId('toaster-step-header');
        expect(header).toHaveClass('sticky', 'top-0');

        const ruler = screen.getByTestId('toaster-step-ruler');
        expect(header).toContainElement(ruler);
    });

    it.each([20, -1])('marks no current step when currentStep is %i', (currentStep) => {
        renderSeq({ pattern: makePattern(2, 16), currentStep, isPlaying: true });

        expect(document.querySelectorAll('[data-current="true"]')).toHaveLength(0);
        expect(document.querySelectorAll('[aria-current="step"]')).toHaveLength(0);
    });
});
