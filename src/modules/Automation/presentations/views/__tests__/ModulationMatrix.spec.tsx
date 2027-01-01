import { act, render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { executeUserAppAction } from '#/modules/Command/useCases';

import { modulationDragPreviewStore } from '../../../stores/modulationDragPreviewStore';
import { mappingAmountDragState } from '../../../useCases/modulation/mappingAmountDragState';
import { setModulationDisplayDependencies } from '../../../useCases/modulation/setModulationDisplayDependencies';
import { ModulationMatrix } from '../ModulationMatrix';
import { OFFERED_MODULATOR_KINDS } from '../offeredModulatorKinds';

type StoreValue = {
    modulators: Array<{
        id: string;
        name: string;
        kind: 'lfo' | 'envelope' | 'step';
        trackId: string;
        enabled: boolean;
        mappings: Array<{
            targetTrackId: string;
            targetDeviceId: string;
            targetParamId: string;
            amount: number;
        }>;
    }>;
};

type TrackRef = {
    id: string;
    name: string;
    devices: Array<{ id: string; name: string; type: string }>;
};

function makeModulatorWithMapping(amount: number): StoreValue['modulators'][number] {
    return {
        id: 'mod-1',
        name: 'LFO 1',
        kind: 'lfo',
        trackId: 'track-1',
        enabled: true,
        mappings: [{ targetTrackId: 'track-1', targetDeviceId: 'device-1', targetParamId: 'cutoff', amount }],
    };
}

function makeModulatorWithTwoMappings(amountA: number, amountB: number): StoreValue['modulators'][number] {
    return {
        id: 'mod-1',
        name: 'LFO 1',
        kind: 'lfo',
        trackId: 'track-1',
        enabled: true,
        mappings: [
            { targetTrackId: 'track-1', targetDeviceId: 'device-1', targetParamId: 'cutoff', amount: amountA },
            { targetTrackId: 'track-1', targetDeviceId: 'device-1', targetParamId: 'resonance', amount: amountB },
        ],
    };
}

function makeTrack(id: string, name: string): TrackRef {
    return { id, name, devices: [{ id: 'device-1', name: 'Filter', type: 'mock-plugin' }] };
}

function currentAmount(paramId = 'cutoff'): number | undefined {
    return mocks.modState.modulators[0]?.mappings.find((mapping) => mapping.targetParamId === paramId)?.amount;
}

/** Captures rAF callbacks without running them, so a test decides when a frame ends. */
function stubAnimationFrame() {
    const requestAnimationFrameMock = vi.fn((): number => 101);
    vi.stubGlobal('requestAnimationFrame', requestAnimationFrameMock);
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    return { requestAnimationFrameMock };
}

const mocks = vi.hoisted(() => {
    const modState: StoreValue = { modulators: [] };
    return {
        modState,
        trackState: { tracks: [] as TrackRef[] },
        // Real `updateMapping` runs against the fake store below; this records
        // every store write so a drag gesture can be proven to write once.
        storeSet: vi.fn<(next: StoreValue) => void>(),
        pushUndoEntry: vi.fn<(label: string, undoFn: () => void, redoFn: () => void) => void>(),
        captureProjectAuthority: vi.fn(() => ({ isCurrent: vi.fn(() => true) })),
    };
});

vi.mock('#/modules/Project/useCases', () => ({
    captureProjectTransitionAuthority: mocks.captureProjectAuthority,
}));

vi.mock('#/infra/store/useStore', () => ({
    useStore: (store: { __id?: string }, defaultValue: unknown) => {
        if (store.__id === 'modulation') {
            return mocks.modState;
        }
        if (store.__id === 'track') {
            return mocks.trackState;
        }
        return defaultValue;
    },
}));

vi.mock('../../../stores/modulationStore', () => ({
    modulationStore: {
        __id: 'modulation',
        get value(): StoreValue {
            return mocks.modState;
        },
        set(next: StoreValue) {
            mocks.storeSet(next);
            mocks.modState = next;
        },
    },
}));

vi.mock('#/modules/Arrangement/stores', () => ({
    trackStore: {
        __id: 'track',
        get value() {
            return mocks.trackState;
        },
    },
    defaultTrackState: { tracks: [], selectedTrackId: null },
    // The action-routed graph reaches revertMappingsToBase, which imports this
    // from the barrel; the mock has to supply every name the graph imports.
    resolveEligibleDeviceWriteTarget: vi.fn(() => ({ status: 'missing' })),
}));

vi.mock('#/modules/Arrangement/useCases', () => ({
    getPluginById: () => ({
        parameters: [
            { id: 'cutoff', name: 'Cutoff', automatable: true, minValue: 0, maxValue: 1 },
            { id: 'resonance', name: 'Resonance', automatable: true, minValue: 0, maxValue: 1 },
        ],
    }),
}));

vi.mock('#/modules/Command/useCases', () => ({
    executeUserAppAction: vi.fn(),
    isAppActionCommittedError: () => false,
    pushUndoEntry: mocks.pushUndoEntry,
}));

// Add, remove, rename, enable/disable, mapping add and mapping remove dispatch
// through the command path (#4617); the assertions below pin the dispatched
// actions, not the bare use cases. The amount-drag gesture keeps its own
// use cases (see the coalescing tests above).

describe('ModulationMatrix', () => {
    beforeEach(() => {
        setModulationDisplayDependencies({
            getPlannedDisplayTrackState: () => {
                throw new Error('Unexpected planned display read');
            },
            getParameterName: (_type, id) => {
                if (id === 'cutoff') {
                    return 'Cutoff';
                }
                if (id === 'resonance') {
                    return 'Resonance';
                }
                return undefined;
            },
        });
        vi.clearAllMocks();
        mocks.modState = { modulators: [] };
        mocks.trackState = { tracks: [] };
        modulationDragPreviewStore.set({ modulatorId: null, projectAuthority: null });
    });

    afterEach(() => {
        mappingAmountDragState.activeSessions.clear();
        vi.unstubAllGlobals();
    });

    it('should render without crashing', () => {
        const { container } = render(<ModulationMatrix />);
        expect(container.firstChild).not.toBeNull();
    });

    it('should render empty state when there are no modulators', () => {
        render(<ModulationMatrix />);
        expect(screen.getByText('No modulators')).toBeInTheDocument();
    });

    it('should render a card per modulator when present', () => {
        mocks.modState.modulators = [
            {
                id: 'mod-1',
                name: 'LFO 1',
                kind: 'lfo',
                trackId: 'track-1',
                enabled: true,
                mappings: [],
            },
            {
                id: 'mod-2',
                name: 'Env 1',
                kind: 'envelope',
                trackId: 'track-1',
                enabled: true,
                mappings: [],
            },
        ];
        const view = render(<ModulationMatrix />);
        expect(screen.getByLabelText('Rename modulator LFO 1')).toBeInTheDocument();
        expect(screen.getByLabelText('Rename modulator Env 1')).toBeInTheDocument();
        const originalModState = mocks.modState;
        mocks.modState = {
            modulators: [
                { ...originalModState.modulators[0]!, name: 'Renamed LFO' },
                ...originalModState.modulators.slice(1),
            ],
        };
        view.rerender(<ModulationMatrix />);
        expect(screen.getByLabelText('Rename modulator Renamed LFO')).toBeInTheDocument();
        expect(screen.queryByLabelText('Rename modulator LFO 1')).not.toBeInTheDocument();
        mocks.modState = {
            modulators: [
                { ...originalModState.modulators[0]!, name: '   ' },
                ...originalModState.modulators.slice(1),
            ],
        };
        view.rerender(<ModulationMatrix />);
        expect(screen.getByLabelText('Rename modulator mod-1')).toBeInTheDocument();
        mocks.modState = originalModState;
        view.rerender(<ModulationMatrix />);
        expect(screen.getByRole('button', { name: 'Drag modulator LFO 1 to a parameter' })).toHaveAttribute(
            'draggable',
            'true'
        );
        expect(screen.getByRole('button', { name: 'Drag modulator Env 1 to a parameter' })).toHaveAttribute(
            'draggable',
            'true'
        );
    });

    it('starts and clears a transient source drag without changing a mapping', () => {
        mocks.modState = { modulators: [makeModulatorWithMapping(0.2)] };
        const view = render(<ModulationMatrix />);
        const handle = screen.getByRole('button', { name: 'Drag modulator LFO 1 to a parameter' });
        const dataTransfer = { setData: vi.fn(), effectAllowed: '' };

        fireEvent.dragStart(handle, { dataTransfer });
        expect(mocks.captureProjectAuthority).toHaveBeenCalledTimes(1);
        expect(modulationDragPreviewStore.value?.modulatorId).toBe('mod-1');
        expect(modulationDragPreviewStore.value?.projectAuthority).toBe(
            mocks.captureProjectAuthority.mock.results[0]?.value
        );
        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(dataTransfer.setData).toHaveBeenCalledWith('application/x-sourdaw-modulator', 'mod-1');

        fireEvent.dragEnd(handle);
        expect(modulationDragPreviewStore.value?.modulatorId).toBeNull();
        fireEvent.dragStart(handle, { dataTransfer });
        fireEvent.keyDown(window, { key: 'Escape' });
        expect(modulationDragPreviewStore.value?.modulatorId).toBeNull();
        fireEvent.dragStart(handle, { dataTransfer });
        view.unmount();
        expect(modulationDragPreviewStore.value?.modulatorId).toBeNull();
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('should open the new modulator form on clicking New Modulator', () => {
        render(<ModulationMatrix />);
        const newButton = screen.getByRole('button', { name: /new modulator/i });
        expect(newButton).toHaveAttribute('aria-expanded', 'false');
        fireEvent.click(newButton);
        expect(newButton).toHaveAttribute('aria-expanded', 'true');
        expect(screen.getByLabelText('Modulator name')).toBeInTheDocument();
        expect(screen.getByLabelText('Modulator kind')).toBeInTheDocument();
    });

    it('offers exactly the declared modulator kinds and not the hidden Envelope kind', () => {
        render(<ModulationMatrix />);
        fireEvent.click(screen.getByRole('button', { name: /new modulator/i }));

        const options = within(screen.getByLabelText('Modulator kind')).getAllByRole('option');
        expect(options.map((option) => option.getAttribute('value'))).toEqual(
            OFFERED_MODULATOR_KINDS.map(({ kind }) => kind)
        );
        expect(options.map((option) => option.textContent)).toEqual(OFFERED_MODULATOR_KINDS.map(({ label }) => label));
        expect(options.map((option) => option.textContent)).not.toContain('Envelope');
    });

    it('should expose a region role with an accessible name', () => {
        render(<ModulationMatrix />);
        const region = screen.getByRole('region', { name: /modulation matrix/i });
        expect(region).toBeInTheDocument();
    });

    it('should coalesce an amount drag into one store write and one undo entry per gesture', () => {
        stubAnimationFrame();
        mocks.modState = { modulators: [makeModulatorWithMapping(0.2)] };
        render(<ModulationMatrix />);

        const slider = screen.getByLabelText(/Amount for /);
        fireEvent.pointerDown(slider);
        for (const value of ['0.3', '0.4', '0.5', '0.6', '0.7']) {
            fireEvent.change(slider, { target: { value } });
        }
        // Nothing is written mid-gesture: writes are coalesced per frame.
        expect(mocks.storeSet).not.toHaveBeenCalled();

        fireEvent.pointerUp(slider);

        expect(mocks.storeSet).toHaveBeenCalledTimes(1);
        expect(currentAmount()).toBe(0.7);
        expect(mocks.pushUndoEntry).toHaveBeenCalledTimes(1);

        const [, undo, redo] = mocks.pushUndoEntry.mock.calls[0]!;
        undo();
        expect(currentAmount()).toBe(0.2);
        redo();
        expect(currentAmount()).toBe(0.7);
    });

    it('should resync the default track selection when tracks arrive after the form opened', async () => {
        const view = render(<ModulationMatrix />);
        fireEvent.click(screen.getByRole('button', { name: /new modulator/i }));

        expect(screen.getByLabelText('Modulator track scope')).toHaveValue('');
        expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled();

        mocks.trackState = { tracks: [makeTrack('track-1', 'Lead')] };
        view.rerender(<ModulationMatrix />);

        expect(screen.getByLabelText('Modulator track scope')).toHaveValue('track-1');
        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'Add' }));
        });

        expect(executeUserAppAction).toHaveBeenCalledTimes(1);
        expect(vi.mocked(executeUserAppAction).mock.calls[0]![0]).toEqual({
            type: 'addModulator',
            payload: {
                modulatorId: expect.any(String),
                modulator: expect.objectContaining({ trackId: 'track-1', kind: 'lfo' }),
            },
        });
    });

    it('keeps the first hydrated track and the draft after track reordering or removal', () => {
        const view = render(<ModulationMatrix />);
        fireEvent.click(screen.getByRole('button', { name: 'New Modulator' }));
        fireEvent.change(screen.getByLabelText('Modulator name'), { target: { value: 'Waiting for drums' } });
        const drums = makeTrack('drums', 'Drums');
        const keys = makeTrack('keys', 'Keys');
        for (const tracks of [[drums, keys], [keys, drums], [keys]]) {
            mocks.trackState = { tracks };
            view.rerender(<ModulationMatrix />);
            expect(screen.getByLabelText('Modulator track scope')).toHaveValue('drums');
            expect(screen.getByLabelText('Modulator name')).toHaveValue('Waiting for drums');
        }
        expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled();
    });

    it('keeps a named draft and mapped source when a dispatched creation commits nothing', async () => {
        mocks.trackState = { tracks: [makeTrack('track-1', 'Lead')] };
        mocks.modState = { modulators: [makeModulatorWithMapping(-0.37)] };
        render(<ModulationMatrix />);
        fireEvent.click(screen.getByRole('button', { name: 'New Modulator' }));
        fireEvent.change(screen.getByLabelText('Modulator name'), { target: { value: 'Second source' } });
        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'Add' }));
        });
        expect(screen.getByRole('alert')).toHaveTextContent(/try again/i);
        expect(screen.getByLabelText('Modulator name')).toHaveValue('Second source');
        expect(screen.getByLabelText(/Amount for LFO 1/)).toHaveValue('-0.37');
    });

    it('waits for its own source before closing and returning focus', async () => {
        const pending = Promise.withResolvers<void>();
        vi.mocked(executeUserAppAction).mockReturnValueOnce(pending.promise);
        mocks.trackState = { tracks: [makeTrack('track-1', 'Lead')] };
        render(<ModulationMatrix />);
        const trigger = screen.getByRole('button', { name: 'New Modulator' });
        fireEvent.click(trigger);
        const submit = screen.getByRole('button', { name: 'Add' });
        fireEvent.click(submit);
        expect(submit).toBeDisabled();
        fireEvent.click(submit);
        expect(executeUserAppAction).toHaveBeenCalledTimes(1);
        const action = vi.mocked(executeUserAppAction).mock.calls[0]![0];
        if (action.type !== 'addModulator' || !action.payload.modulatorId) {
            throw new Error('Expected creation with a stable source identity');
        }
        mocks.modState.modulators.push({ ...makeModulatorWithMapping(0.4), id: action.payload.modulatorId });
        vi.mocked(executeUserAppAction).mock.calls[0]![1]?.onCommitted?.();
        await act(async () => pending.resolve());
        expect(trigger).toHaveAttribute('aria-expanded', 'false');
        expect(trigger).toHaveFocus();
    });

    it('withdraws commit authority if the selected track disappears and retains the draft', async () => {
        const pending = Promise.withResolvers<void>();
        vi.mocked(executeUserAppAction).mockReturnValueOnce(pending.promise);
        mocks.trackState = { tracks: [makeTrack('track-1', 'Lead'), makeTrack('track-2', 'Keys')] };
        const view = render(<ModulationMatrix />);
        fireEvent.click(screen.getByRole('button', { name: 'New Modulator' }));
        fireEvent.click(screen.getByRole('button', { name: 'Add' }));
        const options = vi.mocked(executeUserAppAction).mock.calls[0]![1];
        expect(options?.shouldCommit?.()).toBe(true);
        mocks.trackState = { tracks: [makeTrack('track-2', 'Keys')] };
        view.rerender(<ModulationMatrix />);
        expect(options?.shouldCommit?.()).toBe(false);
        await act(async () => pending.resolve());
        expect(screen.getByRole('alert')).toBeVisible();
        expect(screen.getByLabelText('Modulator track scope')).toHaveValue('track-1');
        expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled();
        fireEvent.change(screen.getByLabelText('Modulator track scope'), { target: { value: 'track-2' } });
        expect(screen.getByRole('button', { name: 'Add' })).toBeEnabled();
    });

    it('focuses native controls in the open creation form and the existing mapping list', () => {
        mocks.modState = { modulators: [makeModulatorWithMapping(0.2)] };
        mocks.trackState = { tracks: [makeTrack('track-1', 'Lead')] };
        render(<ModulationMatrix />);
        fireEvent.click(screen.getByRole('button', { name: 'New Modulator' }));

        const form = within(screen.getByRole('region', { name: 'New modulator form' }));
        const list = within(screen.getByRole('region', { name: 'Modulators and mappings' }));
        expect(form.getByRole('textbox', { name: 'Modulator name' })).toHaveFocus();
        for (const control of [
            form.getByRole('button', { name: 'Add' }),
            list.getByRole('button', { name: 'Add Mapping' }),
            list.getByRole('slider', { name: /Amount for/ }),
            list.getByRole('button', { name: 'Remove mapping' }),
        ]) {
            expect(control.tabIndex).toBe(0);
            control.focus();
            expect(control).toHaveFocus();
        }
    });

    it('dispatches the modulator and mapping edits through the command path', () => {
        mocks.modState = { modulators: [makeModulatorWithMapping(0.2)] };
        mocks.trackState = { tracks: [makeTrack('track-1', 'Lead')] };
        render(<ModulationMatrix />);

        // Rename edits the name field.
        fireEvent.change(screen.getByLabelText('Rename modulator LFO 1'), { target: { value: 'Wobble' } });
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'updateModulator',
            payload: { modulatorId: 'mod-1', patch: { name: 'Wobble' } },
        });

        // The enabled checkbox patches enabled.
        fireEvent.click(screen.getByRole('checkbox'));
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'updateModulator',
            payload: { modulatorId: 'mod-1', patch: { enabled: false } },
        });

        // The mapping row's remove button targets the exact destination triple.
        fireEvent.click(screen.getByLabelText('Remove mapping'));
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'removeMapping',
            payload: {
                modulatorId: 'mod-1',
                target: { targetTrackId: 'track-1', targetDeviceId: 'device-1', targetParamId: 'cutoff' },
            },
        });

        // The card's remove button targets the modulator id.
        fireEvent.click(screen.getByLabelText('Remove modulator LFO 1'));
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'removeModulator',
            payload: { modulatorId: 'mod-1' },
        });
    });

    it('dispatches a mapping add from the picker with the chosen destination', async () => {
        mocks.modState = { modulators: [makeModulatorWithMapping(0.2)] };
        mocks.trackState = { tracks: [makeTrack('track-1', 'Lead')] };
        render(<ModulationMatrix />);

        fireEvent.click(screen.getByRole('button', { name: 'Add Mapping' }));
        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'Add' }));
        });

        expect(executeUserAppAction).toHaveBeenCalledWith(
            {
                type: 'addMapping',
                payload: {
                    modulatorId: 'mod-1',
                    mapping: {
                        targetTrackId: 'track-1',
                        targetDeviceId: 'device-1',
                        targetParamId: 'cutoff',
                        amount: 0.5,
                    },
                },
            },
            expect.anything()
        );
    });

    it('identifies a tuned destination, closes on an admitted duplicate and retains the picker on a lock', async () => {
        mocks.modState = { modulators: [makeModulatorWithMapping(-0.37)] };
        mocks.trackState = { tracks: [makeTrack('track-1', 'Lead')] };
        render(<ModulationMatrix />);
        const trigger = screen.getByRole('button', { name: 'Add Mapping' });
        fireEvent.click(trigger);
        expect(screen.getByRole('status')).toHaveTextContent(/already mapped.*-0.37/i);
        // A production lock resolves without reaching the materialized-action observer.
        vi.mocked(executeUserAppAction).mockResolvedValueOnce();
        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'Add' }));
        });
        expect(screen.getByRole('alert')).toHaveTextContent(/locks/i);
        expect(screen.getByLabelText('Target parameter')).toHaveValue('cutoff');

        // Admitted no-ops notify this observer, but never the committed observer.
        vi.mocked(executeUserAppAction).mockImplementationOnce(async (action, options) => {
            options?.observeMaterializedAction?.(action);
        });
        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'Add' }));
        });
        expect(screen.queryByLabelText('Target parameter')).not.toBeInTheDocument();
        expect(trigger).toHaveFocus();
        expect(screen.getByLabelText(/Amount for LFO 1/)).toHaveValue('-0.37');
    });

    it('keeps the chosen mapping target when its dispatch rejects', async () => {
        mocks.modState = { modulators: [makeModulatorWithMapping(-0.37)] };
        mocks.trackState = { tracks: [makeTrack('track-1', 'Lead')] };
        vi.mocked(executeUserAppAction).mockRejectedValueOnce(new Error('Device unavailable'));
        render(<ModulationMatrix />);
        fireEvent.click(screen.getByRole('button', { name: 'Add Mapping' }));
        fireEvent.change(screen.getByLabelText('Target parameter'), { target: { value: 'resonance' } });
        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'Add' }));
        });
        expect(screen.getByRole('alert')).toHaveTextContent(/Device unavailable.*try again/i);
        expect(screen.getByLabelText('Target parameter')).toHaveValue('resonance');
        expect(currentAmount()).toBe(-0.37);
    });

    it('should keep a second mapping drag off the first mapping’s active session', () => {
        stubAnimationFrame();
        mocks.modState = { modulators: [makeModulatorWithTwoMappings(0.2, 0.4)] };
        mocks.trackState = { tracks: [makeTrack('track-1', 'Lead')] };
        render(<ModulationMatrix />);

        expect(screen.getByText('Lead · Filter · Cutoff')).toBeInTheDocument();
        expect(screen.getByText('Lead · Filter · Resonance')).toBeInTheDocument();

        const sliderCutoff = screen.getByLabelText(/Amount for .* Cutoff$/);
        const sliderResonance = screen.getByLabelText(/Amount for .* Resonance$/);

        // Finger 1 starts dragging the cutoff slider (its session goes active).
        fireEvent.pointerDown(sliderCutoff);
        fireEvent.change(sliderCutoff, { target: { value: '0.3' } });
        // Finger 2 drags the resonance slider while cutoff's session is live.
        fireEvent.change(sliderResonance, { target: { value: '-0.5' } });

        // The resonance change committed to ITS OWN mapping synchronously…
        expect(currentAmount('resonance')).toBe(-0.5);
        // …and did not paint into the cutoff gesture: cutoff still holds its
        // own dragged amount once its own gesture ends.
        fireEvent.pointerUp(sliderCutoff);
        expect(currentAmount('cutoff')).toBe(0.3);

        // One undo entry per gesture: B's synchronous commit plus A's drag.
        expect(mocks.pushUndoEntry).toHaveBeenCalledTimes(2);
    });

    it('should push the undo entry at unmount when the row disappears mid-gesture without its own pointerup', () => {
        stubAnimationFrame();
        mocks.modState = { modulators: [makeModulatorWithMapping(0.2)] };
        const view = render(<ModulationMatrix />);

        expect(screen.getByText('track-1 · device-1 · cutoff (unresolved)')).toBeInTheDocument();

        const slider = screen.getByLabelText(/Amount for /);
        fireEvent.pointerDown(slider);
        fireEvent.change(slider, { target: { value: '0.7' } });
        expect(mocks.pushUndoEntry).not.toHaveBeenCalled();

        // The row unmounts (panel closed) before any pointerup arrives.
        view.unmount();

        expect(mocks.pushUndoEntry).toHaveBeenCalledTimes(1);
        expect(currentAmount()).toBe(0.7);
        const [, undo] = mocks.pushUndoEntry.mock.calls[0]!;
        undo();
        expect(currentAmount()).toBe(0.2);
    });

    it('should end only the lifting pointer’s gesture when two drags run concurrently', () => {
        stubAnimationFrame();
        mocks.modState = { modulators: [makeModulatorWithTwoMappings(0.2, 0.4)] };
        mocks.trackState = { tracks: [makeTrack('track-1', 'Lead')] };
        render(<ModulationMatrix />);

        expect(screen.getByText('Lead · Filter · Cutoff')).toBeInTheDocument();
        expect(screen.getByText('Lead · Filter · Resonance')).toBeInTheDocument();

        const sliderCutoff = screen.getByLabelText(/Amount for .* Cutoff$/);
        const sliderResonance = screen.getByLabelText(/Amount for .* Resonance$/);

        // Two pointers, one per mapping, both gestures live at once.
        fireEvent.pointerDown(sliderCutoff, { pointerId: 1 });
        fireEvent.change(sliderCutoff, { target: { value: '0.3' } });
        fireEvent.pointerDown(sliderResonance, { pointerId: 2 });
        fireEvent.change(sliderResonance, { target: { value: '-0.5' } });

        // Pointer 1 lifts. The window pointerup reaches BOTH watches; only
        // pointer 1's gesture may end — pointer 2's session stays live.
        fireEvent.pointerUp(sliderCutoff, { pointerId: 1 });
        expect(currentAmount('cutoff')).toBe(0.3);
        expect(mocks.pushUndoEntry).toHaveBeenCalledTimes(1);

        // Pointer 2's gesture still batches: its change paints, nothing commits.
        fireEvent.change(sliderResonance, { target: { value: '-0.6' } });
        expect(currentAmount('resonance')).toBe(0.4);

        fireEvent.pointerUp(sliderResonance, { pointerId: 2 });
        expect(currentAmount('resonance')).toBe(-0.6);
        expect(mocks.pushUndoEntry).toHaveBeenCalledTimes(2);
    });

    it('should drop the replaced gesture’s watch when a second pointer begins the same mapping', () => {
        stubAnimationFrame();
        mocks.modState = { modulators: [makeModulatorWithMapping(0.2)] };
        render(<ModulationMatrix />);

        const slider = screen.getByLabelText(/Amount for /);

        // Pointer 1 begins a gesture, then pointer 2 replaces it on the same
        // slider: the replacement commits gesture 1 and detaches its watch.
        fireEvent.pointerDown(slider, { pointerId: 1 });
        fireEvent.change(slider, { target: { value: '0.3' } });
        fireEvent.pointerDown(slider, { pointerId: 2 });
        fireEvent.change(slider, { target: { value: '0.5' } });

        // Pointer 1's stray lift must not end pointer 2's gesture: the only
        // undo entry so far is gesture 1's, committed by the replacement.
        fireEvent.pointerUp(slider, { pointerId: 1 });
        expect(mocks.pushUndoEntry).toHaveBeenCalledTimes(1);

        // Pointer 2's gesture owns the session until its own lift.
        fireEvent.pointerUp(slider, { pointerId: 2 });
        expect(currentAmount()).toBe(0.5);
        expect(mocks.pushUndoEntry).toHaveBeenCalledTimes(2);
        const [, undo] = mocks.pushUndoEntry.mock.calls[1]!;
        undo();
        expect(currentAmount()).toBe(0.3);
    });
});
