import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { type TrackStoreState } from '#/modules/Arrangement/stores';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import { type GrooveTemplateState } from '#/modules/MIDI/stores';

import { decodeArpPatternParams, defaultStep, withArpPatternParams } from '../../../models/ArpPattern';
import { type YeastRuntimeStatus } from '../../../models/YeastProcessorProjection';
import { type YeastState } from '../../../stores/yeastStore';
import { YeastPanel } from '../YeastPanel';

const storeMock = vi.hoisted(
    (): {
        yeastState: YeastState | null;
        grooveState: GrooveTemplateState | null;
        setYeastState: ReturnType<typeof vi.fn>;
    } => ({
        yeastState: null,
        grooveState: null,
        setYeastState: vi.fn(),
    })
);
const PANEL_DEVICE_ID = vi.hoisted(() => 'yeast-panel-device');
const grooveMocks = vi.hoisted(() => ({
    setYeastGrooveTemplate: vi.fn(),
    proposeYeastGrooveExtraction: vi.fn(),
}));
const runtimeMocks = vi.hoisted(() => ({
    applyProjection: vi.fn((_projection: readonly { id: string; params: Record<string, number> }[]): Promise<void> =>
        Promise.resolve()
    ),
    getStatus: vi.fn((): YeastRuntimeStatus => 'ready'),
    getError: vi.fn((): string | undefined => undefined),
}));

vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn((_store: unknown, defaultValue: YeastState | GrooveTemplateState | TrackStoreState) => {
        if ('templates' in defaultValue) {
            return storeMock.grooveState ?? defaultValue;
        }
        if ('tracks' in defaultValue) {
            return defaultValue;
        }
        return storeMock.yeastState ?? defaultValue;
    }),
}));

vi.mock('../../../useCases/getYeastGrooveAssignment', () => ({
    getYeastGrooveAssignment: () => ({ templateId: 'pocket-1', amount: 0.75 }),
    YEAST_GROOVE_OWNER_ID: 'yeast-rack',
}));

vi.mock('../../../useCases/setYeastGrooveTemplate', () => ({
    setYeastGrooveTemplate: grooveMocks.setYeastGrooveTemplate,
}));

vi.mock('../../../useCases/proposeYeastGrooveExtraction', () => ({
    proposeYeastGrooveExtraction: grooveMocks.proposeYeastGrooveExtraction,
}));

vi.mock('../../../stores/yeastStore', () => ({
    yeastStore: {
        get value() {
            return storeMock.yeastState;
        },
        set: storeMock.setYeastState,
    },
    // The panel pins its device on mount (issue #2422); these tests drive the
    // store mock directly, so the pin is an observed no-op.
    setActiveYeastDevice: vi.fn(),
    // The panel's device; every rack gesture names it, and the mocked store is its rack.
    getActiveYeastDeviceId: () => PANEL_DEVICE_ID,
    nonActiveYeastDeviceId: () => null,
    yeastDeviceIdsInProjectOrder: () => [PANEL_DEVICE_ID],
    // Groove-assignment reconcile reads the union of every rack; the mocked
    // active rack is the only one these tests carry.
    readAllYeastRacks: () => [storeMock.yeastState ?? { processors: [], uiLevel: 1 }],
}));

vi.mock('../../../engine/yeastRuntime', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../engine/yeastRuntime')>()),
    applyYeastRuntimeProjection: runtimeMocks.applyProjection,
    getYeastRuntimeStatus: runtimeMocks.getStatus,
    getYeastRuntimeError: runtimeMocks.getError,
}));

describe('YeastPanel', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        storeMock.yeastState = null;
        storeMock.grooveState = null;
        vi.clearAllMocks();
        storeMock.setYeastState.mockImplementation((state: YeastState | null) => {
            storeMock.yeastState = state;
        });
        runtimeMocks.applyProjection.mockResolvedValue(undefined);
        runtimeMocks.getStatus.mockReturnValue('ready');
        runtimeMocks.getError.mockReturnValue(undefined);
        // The panel dispatches through the guarded action pipeline (#2111), so
        // the production handlers must resolve for a control write to land.
        clearHandlerRegistry();
        for (const handlerMap of getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true })) {
            registerHandlerMap(handlerMap);
        }
    });

    afterEach(() => {
        clearHandlerRegistry();
    });

    it('keeps task navigation local for a rack restored with a legacy level', () => {
        const restoredRack: YeastState = {
            processors: [{ id: 'arp-1', type: 'arpeggiator', name: 'Arpeggiator', bypassed: false }],
            uiLevel: 5,
        };
        storeMock.yeastState = restoredRack;
        render(<YeastPanel />);

        const tasks = within(screen.getByRole('group', { name: 'Rack tasks' }));
        expect(tasks.getByRole('button', { name: 'Phrase' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('slider', { name: 'Gate' })).toBeVisible();
        expect(screen.queryByRole('region', { name: 'Scheduled event preview' })).not.toBeInTheDocument();
        const preview = screen.getByLabelText('Scheduled event preview');

        fireEvent.click(tasks.getByRole('button', { name: 'Notes' }));
        expect(tasks.getByRole('button', { name: 'Notes' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('region', { name: 'Scheduled event preview' })).toBe(preview);
        expect(screen.queryByRole('slider', { name: 'Gate' })).not.toBeInTheDocument();

        fireEvent.click(tasks.getByRole('button', { name: 'Rack' }));
        const inspect = screen.getByRole('button', { name: 'Inspect Arpeggiator' });
        expect(inspect).toHaveAttribute('aria-expanded', 'false');
        fireEvent.click(inspect);
        expect(inspect).toHaveAttribute('aria-expanded', 'true');
        expect(screen.getByRole('combobox', { name: 'Mode' })).toBeVisible();

        fireEvent.click(tasks.getByRole('button', { name: 'Notes' }));
        expect(screen.getByRole('region', { name: 'Scheduled event preview' })).toBe(preview);
        expect(storeMock.setYeastState).not.toHaveBeenCalled();
        expect(storeMock.yeastState).toBe(restoredRack);
    });

    it('shows a focusable control area while the rack frame stays outside it', () => {
        render(<YeastPanel />);
        const panel = within(screen.getByRole('region', { name: 'Yeast rack panel' }));
        const controls = panel.getByRole('region', { name: 'Rack controls' });
        const tasks = panel.getByRole('group', { name: 'Rack tasks' });
        expect(controls).toHaveAttribute('tabindex', '0');
        controls.focus();
        expect(controls).toHaveFocus();
        expect(controls).not.toContainElement(tasks);
        expect(panel.getByRole('heading', { name: 'Rack frame' })).toBeVisible();
        expect(panel.getByRole('button', { name: 'Arp Off' })).toHaveAttribute('aria-pressed', 'false');
        expect(within(controls).getByRole('button', { name: 'Add Arpeggiator' })).toBeVisible();

        fireEvent.click(within(tasks).getByRole('button', { name: 'Rack' }));
        expect(within(controls).getByText('No processors yet.')).toBeVisible();
        expect(within(controls).getByRole('button', { name: '+ Arpeggiator' })).toBeVisible();
        expect(within(controls).getByRole('button', { name: '+ Euclidean' })).toBeVisible();
    });

    it('binds the Phrase arp controls to the stored processor params', () => {
        storeMock.yeastState = {
            processors: [
                {
                    id: 'arp-1',
                    type: 'arpeggiator',
                    name: 'Lead arp lane',
                    bypassed: false,
                    params: { mode: 2, rate_denom: 16, latch: 1 },
                },
            ],
            uiLevel: 1,
        };

        render(<YeastPanel />);

        expect(screen.getByRole('combobox', { name: 'Mode' })).toHaveValue('2');
        expect(screen.getByRole('slider', { name: 'Rate' })).toHaveAttribute('aria-valuenow', '16');
        // The readout follows the stored rate, not a hardcoded 1/8.
        expect(screen.getByText('1/16')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Latch' })).toHaveAttribute('aria-pressed', 'true');
    });

    it('binds the Phrase envelope knobs to the stored processor params', () => {
        storeMock.yeastState = {
            processors: [
                {
                    id: 'arp-1',
                    type: 'arpeggiator',
                    name: 'Lead arp lane',
                    bypassed: false,
                    params: { gate: 1.2, swing: 0.5, octave_range: 3, fixed_velocity: 64 },
                },
            ],
            uiLevel: 2,
        };

        render(<YeastPanel />);

        expect(screen.getByRole('slider', { name: 'Gate' })).toHaveAttribute('aria-valuenow', '1.2');
        expect(screen.getByRole('slider', { name: 'Swing' })).toHaveAttribute('aria-valuenow', '0.5');
        expect(screen.getByRole('slider', { name: 'Octaves' })).toHaveAttribute('aria-valuenow', '3');
        expect(screen.getByRole('slider', { name: 'Velocity' })).toHaveAttribute('aria-valuenow', '64');
    });

    it('renders honest Gate/Swing readouts at mid-range values instead of a collapsed "%"', () => {
        // Pre-fix both readouts used `unit="%"` with the raw fraction: gate 0.8
        // and swing 0.5 both rendered as "1%" (toFixed(0) of the unscaled
        // value), collapsing the entire range to 0/1/2%. Gate is a note-length
        // multiplier (Arpeggiator.ts multiplies step length by it), not a
        // percentage, so it now reads as "×"; swing is a fraction and is
        // scaled to an honest percent.
        storeMock.yeastState = {
            processors: [
                {
                    id: 'arp-1',
                    type: 'arpeggiator',
                    name: 'Lead arp lane',
                    bypassed: false,
                    params: { gate: 0.8, swing: 0.5 },
                },
            ],
            uiLevel: 2,
        };

        render(<YeastPanel />);

        expect(screen.getByText('0.8×')).toBeInTheDocument();
        expect(screen.getByText('50%')).toBeInTheDocument();
    });

    it('resets a modified Gate knob to its compiled default via alt-click', async () => {
        storeMock.yeastState = {
            processors: [
                {
                    id: 'arp-1',
                    type: 'arpeggiator',
                    name: 'Lead arp lane',
                    bypassed: false,
                    params: { gate: 1.2 },
                },
            ],
            uiLevel: 2,
        };

        render(<YeastPanel />);
        const gateSlider = screen.getByRole('slider', { name: 'Gate' });
        expect(gateSlider).toHaveAttribute('aria-valuenow', '1.2');

        // RotaryKnob treats an alt-clicked pointerdown as reset-to-default
        // rather than the start of a drag. Pre-fix, KnobCol passed
        // `defaultValue={value}` (the live value itself), so
        // `Object.is(value, defaultValue)` was always true and this gesture
        // was a permanent no-op.
        fireEvent.pointerDown(gateSlider, { button: 0, pointerId: 1, altKey: true });

        await waitFor(() => {
            expect(storeMock.yeastState?.processors[0]?.params?.gate).toBe(0.8);
        });
    });

    it('commits an integer when dragging the Octaves knob (integer-domain param)', async () => {
        // Pre-fix, KnobCol hardcoded step={0.01} for every knob including the
        // integer-domain octave_range (1-4). The worker rounds this param
        // (Arpeggiator.ts setParam), so a fractional commit here would store a
        // value the audio thread silently disagrees with.
        storeMock.yeastState = {
            processors: [
                {
                    id: 'arp-1',
                    type: 'arpeggiator',
                    name: 'Lead arp lane',
                    bypassed: false,
                    params: { octave_range: 1 },
                },
            ],
            uiLevel: 2,
        };

        render(<YeastPanel />);
        const octavesSlider = screen.getByRole('slider', { name: 'Octaves' });

        fireEvent.pointerDown(octavesSlider, { button: 0, pointerId: 1, clientY: 100 });
        // deltaY = 55 against a (max-min)/150 = 0.02 sensitivity puts the raw
        // value at 2.1 — step=0.01 would commit 2.1 (fractional); step=1
        // quantizes to the integer 2.
        fireEvent.pointerMove(octavesSlider, { pointerId: 1, clientY: 45 });
        fireEvent.pointerUp(octavesSlider, { pointerId: 1 });

        // The settled value dispatches; the write lands one await later.
        await waitFor(() => {
            expect(storeMock.yeastState?.processors[0]?.params?.octave_range).toBe(2);
        });
        const committed = storeMock.yeastState?.processors[0]?.params?.octave_range;
        expect(Number.isInteger(committed)).toBe(true);
    });

    it('defaults latch to off without a stored param', () => {
        storeMock.yeastState = {
            processors: [
                {
                    id: 'arp-1',
                    type: 'arpeggiator',
                    name: 'Lead arp lane',
                    bypassed: false,
                    params: {},
                },
            ],
            uiLevel: 1,
        };

        render(<YeastPanel />);

        expect(screen.getByRole('button', { name: 'Latch' })).toHaveAttribute('aria-pressed', 'false');
        expect(screen.getByRole('slider', { name: 'Rate' })).toHaveAttribute('aria-valuenow', '8');
    });

    it('should render stored processor rack text', () => {
        storeMock.yeastState = {
            processors: [
                {
                    id: 'arp-1',
                    type: 'arpeggiator',
                    name: 'Lead arp lane',
                    bypassed: false,
                },
                {
                    id: 'chord-1',
                    type: 'chord',
                    name: 'Harmony latch lane',
                    bypassed: true,
                },
            ],
            uiLevel: 3,
        };

        render(<YeastPanel />);

        fireEvent.click(screen.getByRole('button', { name: /^Rack$/ }));
        const chain = within(screen.getByRole('list', { name: 'Processor chain' }));
        expect(chain.getByRole('button', { name: 'Inspect Lead arp lane' })).toBeVisible();
        expect(chain.getByRole('button', { name: 'Inspect Harmony latch lane' })).toBeVisible();
        expect(chain.getByRole('button', { name: 'Lead arp lane enabled' })).toHaveAttribute('aria-pressed', 'true');
        expect(chain.getByRole('button', { name: 'Harmony latch lane enabled' })).toHaveAttribute(
            'aria-pressed',
            'false'
        );
        expect(screen.getByText('1/2 enabled')).toBeVisible();
    });

    describe('processor rack reorder controls', () => {
        const rackState: YeastState = {
            processors: [
                { id: 'arp-1', type: 'arpeggiator', name: 'Arpeggiator', bypassed: false, params: {} },
                { id: 'filter-1', type: 'filter', name: 'Note Filter', bypassed: false, params: {} },
                { id: 'transpose-1', type: 'transposer', name: 'Transposer', bypassed: false, params: {} },
            ],
            uiLevel: 3,
        };

        beforeEach(() => {
            storeMock.yeastState = structuredClone(rackState);
            render(<YeastPanel />);
            fireEvent.click(screen.getByRole('button', { name: /^Rack$/ }));
        });

        it.each(['Move Arpeggiator down', 'Move Note Filter up'])('commits the new order with %s', async (name) => {
            fireEvent.click(screen.getByRole('button', { name }));

            await waitFor(() => {
                expect(storeMock.yeastState?.processors.map((processor) => processor.id)).toEqual([
                    'filter-1',
                    'arp-1',
                    'transpose-1',
                ]);
            });
        });

        it('names the panel device in every reorder, bypass, remove and add it dispatches', async () => {
            undoHistoryStore.set({ past: [], future: [] });
            fireEvent.click(screen.getByRole('button', { name: 'Move Note Filter up' }));
            await waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));
            fireEvent.click(screen.getByRole('button', { name: 'Note Filter enabled' }));
            await waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(2));
            fireEvent.click(screen.getByRole('button', { name: 'Remove Note Filter' }));
            await waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(3));
            fireEvent.click(screen.getByRole('button', { name: '+ Transposer' }));
            await waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(4));

            const recorded = (undoHistoryStore.value?.past ?? []).map((entry) =>
                entry.kind === 'action' ? { type: entry.action.type, payload: entry.action.payload } : null
            );
            expect(recorded).toEqual(
                ['reorderYeastProcessor', 'setYeastProcessorBypass', 'removeYeastProcessor', 'addYeastProcessor'].map(
                    (type) => ({ type, payload: expect.objectContaining({ deviceId: PANEL_DEVICE_ID }) })
                )
            );
        });

        it('disables Up on the first row and Down on the last row', () => {
            expect(screen.getByRole('button', { name: 'Move Arpeggiator up' })).toBeDisabled();
            expect(screen.getByRole('button', { name: 'Move Transposer down' })).toBeDisabled();
            expect(screen.getByRole('button', { name: 'Move Arpeggiator down' })).toBeEnabled();
            expect(screen.getByRole('button', { name: 'Move Transposer up' })).toBeEnabled();
        });

        it('leaves inspection closed when reordering, bypassing, or removing a processor', async () => {
            const inspect = screen.getByRole('button', { name: 'Inspect Note Filter' });
            fireEvent.click(screen.getByRole('button', { name: 'Move Note Filter up' }));
            await waitFor(() => expect(storeMock.yeastState?.processors[0]?.id).toBe('filter-1'));
            expect(inspect).toHaveAttribute('aria-expanded', 'false');

            fireEvent.click(screen.getByRole('button', { name: 'Note Filter enabled' }));
            await waitFor(() => expect(storeMock.yeastState?.processors[0]?.bypassed).toBe(true));
            expect(inspect).toHaveAttribute('aria-expanded', 'false');

            fireEvent.click(screen.getByRole('button', { name: 'Remove Note Filter' }));
            await waitFor(() =>
                expect(storeMock.yeastState?.processors.map((processor) => processor.id)).toEqual([
                    'arp-1',
                    'transpose-1',
                ])
            );
            expect(inspect).toHaveAttribute('aria-expanded', 'false');
        });
    });

    it('reads and edits the processor selected later in the chain', async () => {
        storeMock.yeastState = {
            processors: [
                {
                    id: 'arp-1',
                    name: 'Lead arp',
                    type: 'arpeggiator',
                    bypassed: false,
                    params: { mode: 1 },
                },
                { id: 'arp-2', name: 'Phrase arp', type: 'arpeggiator', bypassed: false, params: { mode: 2 } },
            ],
            uiLevel: 1,
        };

        render(<YeastPanel />);
        fireEvent.click(screen.getByRole('button', { name: /^Rack$/ }));
        const chain = within(screen.getByRole('list', { name: 'Processor chain' }));
        fireEvent.click(chain.getByRole('button', { name: 'Inspect Phrase arp' }));
        const mode = chain.getByRole('combobox', { name: /^Mode$/ });
        expect(mode).toHaveValue('2');
        expect(chain.getByRole('button', { name: 'Inspect Lead arp' })).toHaveAttribute('aria-expanded', 'false');

        fireEvent.change(mode, { target: { value: '3' } });
        await waitFor(() => {
            expect(storeMock.yeastState?.processors.map(({ id, params }) => ({ id, params }))).toEqual([
                { id: 'arp-1', params: { mode: 1 } },
                { id: 'arp-2', params: { mode: 3 } },
            ]);
            expect(runtimeMocks.applyProjection).toHaveBeenLastCalledWith([
                { id: 'arp-1', type: 'arpeggiator', bypassed: false, params: { mode: 1 } },
                { id: 'arp-2', type: 'arpeggiator', bypassed: false, params: { mode: 3 } },
            ]);
        });
    });

    it('should bind a groove processor to the MIDI-owned template library', () => {
        storeMock.yeastState = {
            processors: [{ id: 'groove-1', type: 'groove', name: 'Groove', bypassed: false }],
            uiLevel: 3,
        };
        storeMock.grooveState = {
            templates: [
                {
                    id: 'groove-straight',
                    name: 'Straight',
                    schemaVersion: 1,
                    subdivision: '1/16',
                    slots: [],
                    provenance: { type: 'builtin', sourceId: 'straight' },
                },
                {
                    id: 'pocket-1',
                    name: 'Pocket',
                    schemaVersion: 1,
                    subdivision: '1/16',
                    slots: [{ index: 1, timingOffset: 0.2, dynamicsOffset: -0.1 }],
                    provenance: { type: 'user', sourceId: 'test' },
                },
            ],
            // The panel derives the selected template from the subscribed
            // groove state's assignments (not an impure helper read), so the
            // mock state carries the binding directly.
            assignments: [
                {
                    consumerType: 'yeast-processor',
                    consumerId: 'groove-consumer:yeast-rack:groove-1',
                    templateId: 'pocket-1',
                    amount: 0.75,
                },
            ],
        };

        render(<YeastPanel />);
        fireEvent.click(screen.getByRole('button', { name: /^Rack$/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Inspect Groove' }));
        const templateSelect = screen.getByRole('combobox', { name: 'Groove template' });
        expect(templateSelect).toHaveValue('pocket-1');

        fireEvent.change(templateSelect, { target: { value: 'groove-straight' } });
        expect(grooveMocks.setYeastGrooveTemplate).toHaveBeenCalledWith('groove-1', 'groove-straight');
    });

    it('passes a supported non-default extraction subdivision to the groove drop target', async () => {
        storeMock.yeastState = {
            processors: [{ id: 'groove-1', type: 'groove', name: 'Groove', bypassed: false }],
            uiLevel: 3,
        };
        grooveMocks.proposeYeastGrooveExtraction.mockReturnValue({
            status: 'extracted',
            clipId: 'clip-source',
            sourceName: 'Source clip',
            subdivision: '1/32',
            sourceRevision: 'source-revision',
            template: {
                id: 'groove-clip-source-v1',
                name: 'Source clip groove',
                schemaVersion: 1,
                subdivision: '1/32',
                slots: [{ index: 1, timingOffset: 0.1, dynamicsOffset: 0 }],
                provenance: { type: 'midi-clip', sourceId: 'clip-source', analyzerVersion: 1 },
            },
        });

        render(<YeastPanel />);
        fireEvent.click(screen.getByRole('button', { name: /^Rack$/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Inspect Groove' }));
        fireEvent.change(screen.getByRole('combobox', { name: 'Groove extraction subdivision' }), {
            target: { value: '1/32' },
        });
        fireEvent.drop(screen.getByLabelText('Extract groove from MIDI clip'), {
            dataTransfer: {
                getData: (type: string) => (type === 'application/x-sourdaw-midi-clip' ? 'clip-source' : ''),
            },
        });

        expect(grooveMocks.proposeYeastGrooveExtraction).toHaveBeenCalledWith({
            clipId: 'clip-source',
            subdivision: '1/32',
        });
        expect(await screen.findByText('Previewing “Source clip groove”')).toBeInTheDocument();
    });

    it('reports a rejected processor control update through rack feedback immediately', async () => {
        const error = new Error('Projection update failed');
        storeMock.yeastState = {
            processors: [{ id: 'arp-1', type: 'arpeggiator', name: 'Arpeggiator', bypassed: false }],
            uiLevel: 1,
            runtimeStatus: 'ready',
        };
        runtimeMocks.applyProjection.mockRejectedValueOnce(error);
        runtimeMocks.getStatus.mockReturnValue('unavailable');
        runtimeMocks.getError.mockReturnValue(error.message);

        const view = render(<YeastPanel />);
        fireEvent.change(screen.getByRole('combobox'), { target: { value: '1' } });

        await waitFor(() => {
            expect(storeMock.yeastState).toMatchObject({
                runtimeStatus: 'unavailable',
                runtimeError: error.message,
            });
        });
        view.rerender(<YeastPanel />);

        expect(screen.getByRole('status')).toHaveTextContent('Error');
        fireEvent.click(screen.getByRole('button', { name: 'Notes' }));
        const preview = within(screen.getByRole('region', { name: 'Scheduled event preview' }));
        expect(preview.getByText('Error')).toBeVisible();
        expect(preview.getByText(error.message)).toHaveAttribute('data-reason-code', 'runtime-error');
    });

    it('follows a param change that arrives from another peer', async () => {
        // The controls must track project truth, not latch whatever they first
        // rendered: an inbound CRDT change re-renders the panel with new state.
        storeMock.yeastState = {
            processors: [
                { id: 'arp-1', type: 'arpeggiator', name: 'Arpeggiator', bypassed: false, params: { gate: 1.2 } },
            ],
            uiLevel: 2,
        };
        const view = render(<YeastPanel />);
        expect(screen.getByRole('slider', { name: 'Gate' })).toHaveAttribute('aria-valuenow', '1.2');

        storeMock.yeastState = {
            processors: [
                { id: 'arp-1', type: 'arpeggiator', name: 'Arpeggiator', bypassed: false, params: { gate: 0.3 } },
            ],
            uiLevel: 2,
        };
        view.rerender(<YeastPanel />);

        expect(screen.getByRole('slider', { name: 'Gate' })).toHaveAttribute('aria-valuenow', '0.3');
    });

    describe('arp pattern editor', () => {
        const patternState = (uiLevel: 3 | 5): YeastState => ({
            processors: [
                {
                    id: 'arp-1',
                    type: 'arpeggiator',
                    name: 'Arpeggiator',
                    bypassed: false,
                    params: withArpPatternParams({ mode: 7 }, [
                        { ...defaultStep() },
                        { ...defaultStep(), active: false },
                        { ...defaultStep(), velocity: 40, velocityOverride: true },
                    ]),
                },
            ],
            uiLevel,
            runtimeStatus: 'ready',
        });

        it.each([
            ['Build', 3 as const],
            ['Lab', 5 as const],
        ])('renders the stored pattern on the %s deck', (_deck, uiLevel) => {
            storeMock.yeastState = patternState(uiLevel);

            render(<YeastPanel />);

            // Both surfaces read one stored pattern, so both agree on its
            // length and on which steps are switched off.
            expect(screen.getByText('Steps: 3')).toBeInTheDocument();
            expect(screen.getByRole('button', { name: 'Step 1' })).toHaveAttribute('aria-pressed', 'true');
            expect(screen.getByRole('button', { name: 'Step 2' })).toHaveAttribute('aria-pressed', 'false');
        });

        it.each([
            ['Build', 3 as const],
            ['Lab', 5 as const],
        ])('sends a step edit made on the %s deck to the runtime projection', async (_deck, uiLevel) => {
            const rect = vi
                .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
                .mockReturnValue(new DOMRect(0, 0, 20, 40));
            try {
                storeMock.yeastState = patternState(uiLevel);
                render(<YeastPanel />);

                const step1 = screen.getByRole('button', { name: 'Step 1' });
                fireEvent.pointerDown(step1, { button: 2, clientY: 38 });
                fireEvent.contextMenu(step1, { button: 2 });
                fireEvent.pointerUp(step1, { button: 2 });

                await waitFor(() => {
                    const applied = runtimeMocks.applyProjection.mock.calls
                        .at(-1)?.[0]
                        .find((processor) => processor.id === 'arp-1');
                    expect(decodeArpPatternParams(applied?.params)).toEqual([
                        { ...defaultStep(), active: false },
                        { ...defaultStep(), active: false },
                        { ...defaultStep(), velocity: 40, velocityOverride: true },
                    ]);
                });
                // FIFO dispatches mean any spurious pointerDown velocity paint
                // has already landed before the active: false toggle above.
                expect(runtimeMocks.applyProjection).toHaveBeenCalledTimes(1);
            } finally {
                rect.mockRestore();
            }
        });

        it('grows the stored pattern when a length preset is chosen', async () => {
            storeMock.yeastState = patternState(3);
            render(<YeastPanel />);

            fireEvent.click(screen.getByText('8'));

            await waitFor(() => {
                expect(runtimeMocks.applyProjection).toHaveBeenCalled();
            });
            const applied = runtimeMocks.applyProjection.mock.calls
                .at(-1)?.[0]
                .find((processor) => processor.id === 'arp-1');
            expect(decodeArpPatternParams(applied?.params)).toHaveLength(8);
        });

        it('names the arpeggiator the pattern is bound to', () => {
            // The deck binds the first arpeggiator; with two in the rack the
            // name is the only way to tell whose persisted pattern is shown.
            storeMock.yeastState = {
                processors: [
                    { id: 'arp-1', type: 'arpeggiator', name: 'Lead arp lane', bypassed: false, params: { mode: 7 } },
                    { id: 'arp-2', type: 'arpeggiator', name: 'Bass arp lane', bypassed: false, params: { mode: 7 } },
                ],
                uiLevel: 3,
            };

            render(<YeastPanel />);

            const patternDeck = screen.getByRole('group', { name: 'Arp pattern — Lead arp lane' });
            expect(within(patternDeck).getByText('Lead arp lane')).toBeInTheDocument();
            expect(screen.queryByRole('group', { name: 'Arp pattern — Bass arp lane' })).not.toBeInTheDocument();
        });

        it('commits a step type edit made from the step badge', async () => {
            storeMock.yeastState = patternState(3);
            render(<YeastPanel />);

            fireEvent.click(screen.getByRole('button', { name: 'Step 1 type' }));

            await waitFor(() => {
                expect(runtimeMocks.applyProjection).toHaveBeenCalled();
            });
            const applied = runtimeMocks.applyProjection.mock.calls
                .at(-1)?.[0]
                .find((processor) => processor.id === 'arp-1');
            expect(decodeArpPatternParams(applied?.params)[0]?.stepType).toBe('rest');
        });

        it('commits a note selector edit made from the step badge', async () => {
            storeMock.yeastState = patternState(3);
            render(<YeastPanel />);

            fireEvent.click(screen.getByRole('button', { name: 'Step 1 note selector' }));

            await waitFor(() => {
                expect(runtimeMocks.applyProjection).toHaveBeenCalled();
            });
            const applied = runtimeMocks.applyProjection.mock.calls
                .at(-1)?.[0]
                .find((processor) => processor.id === 'arp-1');
            expect(decodeArpPatternParams(applied?.params)[0]?.noteSelector).toEqual({ type: 'previous' });
        });

        it('adds an arpeggiator through the Phrase action', async () => {
            storeMock.yeastState = { processors: [], uiLevel: 1 };
            render(<YeastPanel />);
            fireEvent.click(screen.getByRole('button', { name: 'Add Arpeggiator' }));
            await waitFor(() => {
                expect(storeMock.yeastState?.processors).toEqual([expect.objectContaining({ type: 'arpeggiator' })]);
            });
        });

        it('recovers focus only when the focused Phrase control disappears', () => {
            storeMock.yeastState = { processors: [], uiLevel: 1 };
            const view = render(<YeastPanel />);
            screen.getByRole('button', { name: 'Add Arpeggiator' }).focus();
            storeMock.yeastState = patternState(3);
            view.rerender(<YeastPanel />);
            expect(screen.getByRole('combobox', { name: 'Mode' })).toHaveFocus();
            storeMock.yeastState = { processors: [], uiLevel: 1 };
            view.rerender(<YeastPanel />);
            expect(screen.getByRole('button', { name: 'Add Arpeggiator' })).toHaveFocus();
            screen.getByRole('button', { name: 'Arp Off' }).focus();
            storeMock.yeastState = patternState(3);
            view.rerender(<YeastPanel />);
            expect(screen.getByRole('button', { name: 'Arp On' })).toHaveFocus();
        });

        it('keeps external focus during mocked rack changes on Notes and panel dismissal', () => {
            storeMock.yeastState = patternState(3);
            const view = render(
                <>
                    <button>Outside</button>
                    <YeastPanel deviceId="device-1" />
                </>
            );
            screen.getByRole('combobox', { name: 'Mode' }).focus();
            fireEvent.click(screen.getByRole('button', { name: 'Notes' }));
            const outside = screen.getByRole('button', { name: 'Outside' });
            outside.focus();
            storeMock.yeastState = { processors: [], uiLevel: 1 };
            view.rerender(
                <>
                    <button>Outside</button>
                    <YeastPanel deviceId="device-2" />
                </>
            );
            expect(outside).toHaveFocus();
            storeMock.yeastState = patternState(3);
            view.rerender(
                <>
                    <button>Outside</button>
                    <YeastPanel deviceId="device-2" />
                </>
            );
            expect(outside).toHaveFocus();
            fireEvent.click(screen.getByRole('button', { name: 'Phrase' }));
            expect(outside).toHaveFocus();
            view.rerender(<button>Outside</button>);
            expect(outside).toHaveFocus();
        });

        it('recovers focus when the pattern shrinks while the arpeggiator stays', () => {
            const longer = patternState(3);
            storeMock.yeastState = longer;
            const view = render(<YeastPanel />);
            screen.getByRole('button', { name: 'Step 3 note selector' }).focus();

            storeMock.yeastState = {
                ...longer,
                processors: longer.processors.map((processor) => ({
                    ...processor,
                    params: withArpPatternParams({ mode: 7 }, [
                        { ...defaultStep() },
                        { ...defaultStep(), active: false },
                    ]),
                })),
            };
            view.rerender(<YeastPanel />);

            expect(screen.getByRole('combobox', { name: 'Mode' })).toHaveFocus();
        });

        it('offers no pattern surface on Phrase without an arpeggiator', () => {
            storeMock.yeastState = { processors: [], uiLevel: 5 };

            render(<YeastPanel />);

            expect(screen.getByRole('button', { name: 'Add Arpeggiator' })).toBeEnabled();
            expect(screen.queryByRole('combobox', { name: 'Mode' })).not.toBeInTheDocument();
            expect(screen.queryByRole('slider', { name: 'Rate' })).not.toBeInTheDocument();
            expect(screen.queryByText(/steps:/i)).not.toBeInTheDocument();
        });
    });
});
