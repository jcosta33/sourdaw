/**
 * The chosen macro's arcs through the whole panel: the real knobs, the real rig and the project.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { TooltipProvider } from '#/components/ui/tooltip';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { resolveEligibleDeviceWriteTarget, trackStore } from '#/modules/Arrangement/stores';
import {
    clampDeviceParameterValue,
    createTrack,
    getArrangementHandlers,
    persistDevicePatch,
} from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory } from '#/modules/Command/useCases';
import { midiLearnStore } from '#/modules/ControlSurface/stores';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import {
    setNotificationEventBus,
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
} from '#/utils/Notification/notificationEventBus';

import {
    DEFAULT_PATCH,
    MACRO_LABELS,
    type FermenterMacroTarget,
    type FermenterPatch,
} from '../../../models/FermenterPatch';
import { fromFermenterDeviceState, toFermenterDeviceState } from '../../../models/FermenterPatchState';
import { fermenterStore } from '../../../stores/fermenterStore';
import { fermenterDependenciesHolder, setFermenterDependencies } from '../../../useCases/fermenterDependencies';
import { fermenterPatchBatcher } from '../../../useCases/fermenterParamBridge/fermenterParamBatcher';
import { getFermenterHandlers } from '../../../useCases/getFermenterHandlers';
import { FermenterPanel } from '../FermenterPanel';

// MIDI learn is offered only where there is MIDI input, which jsdom lacks.
vi.mock('#/utils/platformCapabilities', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/utils/platformCapabilities')>();
    return {
        ...actual,
        getPlatformCapabilities: () => ({ ...actual.getPlatformCapabilities(), hasMidiInput: true }),
    };
});

const DEVICE = 'fermenter-macro-arcs';
const [FIRST_MACRO, SECOND_MACRO] = MACRO_LABELS;

function targetOf(overrides: Partial<FermenterMacroTarget>): FermenterMacroTarget {
    return { target: 'oscLevel', center: 0.5, depth: 0.3, min: 0, max: 1, curve: 'linear', ...overrides };
}

/** The first macro moves Level and Width, the second Noise level, the third Fine, the seventh the warp row. */
const MOVES: FermenterMacroTarget[][] = [
    [targetOf({}), targetOf({ target: 'pulseWidth', center: 0.5, depth: 0.45 })],
    [targetOf({ target: 'noiseLevel', center: 0.4, depth: 0.2 })],
    [targetOf({ target: 'oscFine', center: 0, depth: 50, min: -100, max: 100 })],
    [],
    [],
    [],
    [
        targetOf({ target: 'warpAmount', center: 0.5, depth: 0.25 }),
        targetOf({ target: 'audioModRate', center: 2500, depth: 1250, max: 5000 }),
        targetOf({ target: 'audioModDepth', center: 0.4, depth: 0.2 }),
    ],
];
// A saved patch keeps its mappings only with one for every macro.
const MAPPED: Partial<FermenterPatch> = {
    macroMappings: MACRO_LABELS.map((_, index) => ({ targets: MOVES[index] ?? [] })),
};

const knob = (name: string) => screen.getByRole('slider', { name });
const rig = () => within(screen.getByRole('complementary', { name: 'Macro rig' }));
const arcOf = (name: string): HTMLElement | null => knob(name).querySelector('[data-knob-reach]');

const paintOf = (name: string): string => arcOf(name)?.style.background ?? '';

/** The degrees of the sweep between which a knob's arc is painted; none when it has no arc. */
function degreesOf(name: string): number[] {
    return Array.from(paintOf(name).matchAll(/var\(--[\w-]+\) ([\d.]+)deg/gu)).map((stop) => Number(stop[1]));
}

const spanOf = (name: string): number[] => degreesOf(name).map((degrees) => Math.round(degrees));

function savedPatch() {
    const document = getCrdtDoc<{
        tracks: { tracks: Array<{ devices: Array<{ id: string; deviceState?: unknown }> }> };
    }>('root');
    const device = document?.tracks.tracks.flatMap((track) => track.devices).find(({ id }) => id === DEVICE);
    return fromFermenterDeviceState(device?.deviceState);
}

/**
 * Turns the first macro to its top, to its bottom and up again one step at a time, and reads Warp amount and
 * Detune at every place, both from the knob and from the project.
 */
async function sweepFirstMacro() {
    const places: [key: 'Home' | 'End' | 'ArrowUp', place: number][] = [
        ['End', 1],
        ['Home', 0],
        ...Array.from({ length: 100 }, (_, step): ['ArrowUp', number] => ['ArrowUp', (step + 1) / 100]),
    ];
    // Found once: a search by role over the whole panel at every place would outlast the case.
    const macro = rig().getByRole('slider', { name: FIRST_MACRO });
    const amountKnob = knob('Warp amount');
    const detuneKnob = knob('Detune');
    const readings = () => ({ knob: new Array<number>(), saved: new Array<number>(), paints: new Set<string>() });
    const warp = readings();
    const detune = readings();
    const paintOn = (slider: HTMLElement) =>
        slider.querySelector<HTMLElement>('[data-knob-reach]')?.style.background ?? '';

    for (const [key, place] of places) {
        fireEvent.keyDown(macro, { key });
        await waitFor(() => expect(savedPatch()?.macros[0]).toBeCloseTo(place, 9));
        warp.knob.push(Number(amountKnob.getAttribute('aria-valuenow')));
        warp.saved.push(savedPatch()?.warpAmount ?? Number.NaN);
        warp.paints.add(paintOn(amountKnob));
        detune.knob.push(Number(detuneKnob.getAttribute('aria-valuenow')));
        detune.saved.push(savedPatch()?.unisonDetune ?? Number.NaN);
        detune.paints.add(paintOn(detuneKnob));
    }

    return { warp, detune };
}

/** A patch whose first macro moves Warp amount and Detune, with the lowest each may be taken. */
function warpAndDetune(lowest: { warpAmount: number; unisonDetune: number }): Partial<FermenterPatch> {
    const targets = [
        targetOf({ target: 'warpAmount', center: 0.42, depth: 0.34, min: lowest.warpAmount, curve: 'exponential' }),
        targetOf({ target: 'unisonDetune', center: 40, depth: 22, min: lowest.unisonDetune, max: 100 }),
    ];
    return { macroMappings: MACRO_LABELS.map((_, index) => ({ targets: index === 0 ? targets : [] })) };
}

const range = (values: number[]): number[] => [Math.min(...values), Math.max(...values)];

/** A sweep is 102 key presses, and each one saves the project and draws the panel again. */
const SWEEP = { timeout: 60_000 };

/** The names of the knobs that have an arc. */
function arcedKnobs(): (string | null)[] {
    return screen
        .getAllByRole('slider')
        .filter((slider) => slider.querySelector('[data-knob-reach]'))
        .map((slider) => slider.getAttribute('aria-label'));
}

function type(field: string, text: string): void {
    const input = screen.getByRole('textbox', { name: field });
    fireEvent.change(input, { target: { value: text } });
    fireEvent.blur(input);
}

describe('Fermenter macro arcs', () => {
    beforeEach(async () => {
        fillActionDispatchRegisteredPorts();
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        registerDeviceEnginePorts();
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: async () => undefined });
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Fermenter macro arcs');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getFermenterHandlers());
        clearUndoHistory();
        projectStore.set({ ...defaultProjectStoreState, loading: false });
        setNotificationEventBus(
            createEventBus<{
                'ui.notify': NotifyPayload;
                'ui.confirm': ConfirmPayload;
                'ui.prompt': PromptPayload;
            }>()
        );
        setFermenterDependencies({
            clampDeviceParameterValue,
            persistDevicePatch,
            resolveEligibleDeviceWriteTarget,
            updateDeviceParam: vi.fn(),
            updateDevicePatch: vi.fn(),
            getAllTracks: () => trackStore.value?.tracks ?? [],
        });
    });

    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
        fermenterPatchBatcher.cancel(DEVICE);
        clearHandlerRegistry();
        clearUndoHistory();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        flushAutomergeStorageWrites();
        removeCrdtDoc('root');
        configureAutomergeStoragePort(null);
        fermenterStore.set({});
        fermenterDependenciesHolder.current = null;
    });

    function renderPanel(patch: Partial<FermenterPatch>) {
        trackStore.set({
            tracks: [
                {
                    ...createTrack({ id: 'track', name: 'Track', kind: 'midi' }),
                    devices: [
                        {
                            id: DEVICE,
                            type: 'fermenter',
                            name: 'Fermenter',
                            bypassed: false,
                            parameterValues: {},
                            deviceState: toFermenterDeviceState({ ...DEFAULT_PATCH, ...patch }),
                        },
                    ],
                },
            ],
            selectedTrackId: 'track',
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
        fermenterStore.set({});
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        return render(
            <QueryClientProvider client={client}>
                <FermenterPanel deviceId={DEVICE} />
            </QueryClientProvider>,
            { wrapper: TooltipProvider }
        );
    }

    it('draws an arc on each knob the chosen macro moves, and on no other', () => {
        renderPanel(MAPPED);

        expect(arcedKnobs()).toEqual(['Level', 'Pulse width']);
        expect(spanOf('Level')).toEqual([54, 216]);
    });

    it('moves the arcs to the knobs of the macro that is chosen next', () => {
        renderPanel(MAPPED);

        fireEvent.click(rig().getByRole('button', { name: SECOND_MACRO }));

        expect(arcedKnobs()).toEqual(['Noise level']);
        expect(spanOf('Noise level')).toEqual([54, 162]);
    });

    it('spans both sides of the center of a bipolar knob', () => {
        renderPanel(MAPPED);

        fireEvent.click(rig().getByRole('button', { name: MACRO_LABELS[2] }));

        expect(knob('Fine')).toHaveAttribute('aria-valuemin', '-100');
        expect(spanOf('Fine')).toEqual([68, 203]);
    });

    it('draws an arc on every Modulation knob the chosen macro moves', () => {
        const targets = (
            [
                'msegToFilter',
                'seqRate',
                'seqToPitch',
                'chaosAmount',
                'chaosSpeed',
                'oscDrift',
                'portamentoTime',
            ] as const
        ).map((target) => targetOf({ target, center: 0.5, depth: 0.3, max: 10 }));
        renderPanel({ macroMappings: MACRO_LABELS.map((_, index) => ({ targets: index === 0 ? targets : [] })) });

        fireEvent.click(screen.getByRole('tab', { name: 'Modulation' }));

        expect(arcedKnobs()).toEqual([
            'MSEG to filter',
            'Step sequencer rate',
            'Step sequencer to pitch',
            'Chaos amount',
            'Chaos speed',
            'Oscillator drift',
            'Portamento time',
        ]);
    });

    it('gives the macro knobs no arc, even where a macro names its own parameter', () => {
        renderPanel(MAPPED);

        const macroArcs = rig()
            .getAllByRole('slider')
            .filter((slider) => slider.querySelector('[data-knob-reach]'));

        expect(macroArcs).toEqual([]);
    });

    it('keeps the arc of a knob that is dimmed for having no effect', () => {
        renderPanel(MAPPED);

        const dial = arcOf('Pulse width')?.parentElement;

        expect(dial).toHaveClass('opacity-45');
    });

    it('leaves the arc where it is while the macro turns and the knob follows', async () => {
        renderPanel(MAPPED);

        // One step below the middle, so neither end of the arc is where the macro stands.
        fireEvent.keyDown(rig().getByRole('slider', { name: FIRST_MACRO }), { key: 'ArrowDown' });

        await waitFor(() => expect(knob('Level')).not.toHaveAttribute('aria-valuenow', String(DEFAULT_PATCH.oscLevel)));
        expect(spanOf('Level')).toEqual([54, 216]);
    });

    it('leaves the arc where it is during a drag on the motion pad', () => {
        renderPanel(MAPPED);
        const pad = screen.getByRole('group', { name: 'Motion and Bright pad' });
        Object.assign(pad, { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn() });
        vi.spyOn(pad, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 100));

        // The far left of the pad takes the first macro to 0.
        fireEvent.pointerDown(pad, { button: 0, pointerId: 1, clientX: 0, clientY: 50 });

        expect(rig().getByRole('slider', { name: FIRST_MACRO })).toHaveAttribute('aria-valuenow', '0');
        expect(spanOf('Level')).toEqual([54, 216]);
    });

    it('paints each arc from the lowest to the highest value its macro reaches', SWEEP, async () => {
        renderPanel(warpAndDetune({ warpAmount: 0, unisonDetune: 0 }));

        const { warp, detune } = await sweepFirstMacro();

        // 0.42 minus and plus 0.34, and 40 minus and plus 22 cents.
        for (const values of [warp.knob, warp.saved]) {
            expect(range(values)[0]).toBeCloseTo(0.08, 9);
            expect(range(values)[1]).toBeCloseTo(0.76, 9);
        }
        for (const values of [detune.knob, detune.saved]) {
            expect(range(values)).toEqual([18, 62]);
        }
        // Those values on the 270 degree sweeps of a 0 to 1 and a 0 to 100 knob.
        expect(warp.paints.size).toBe(1);
        expect(degreesOf('Warp amount')[0]).toBeCloseTo(21.6, 9);
        expect(degreesOf('Warp amount')[1]).toBeCloseTo(205.2, 9);
        expect(detune.paints.size).toBe(1);
        expect(degreesOf('Detune')[0]).toBeCloseTo(48.6, 9);
        expect(degreesOf('Detune')[1]).toBeCloseTo(167.4, 9);
    });

    it('starts each arc at the center where a limit stops the macro going below it', SWEEP, async () => {
        renderPanel(warpAndDetune({ warpAmount: 0.42, unisonDetune: 40 }));

        const { warp, detune } = await sweepFirstMacro();

        // The second place is the macro at 0.
        expect(warp.saved[1]).toBeCloseTo(0.42, 9);
        expect(detune.saved[1]).toBe(40);
        for (const values of [warp.knob, warp.saved]) {
            expect(range(values)[0]).toBeCloseTo(0.42, 9);
            expect(range(values)[1]).toBeCloseTo(0.76, 9);
        }
        for (const values of [detune.knob, detune.saved]) {
            expect(range(values)).toEqual([40, 62]);
        }
        expect(warp.paints.size).toBe(1);
        expect(degreesOf('Warp amount')[0]).toBeCloseTo(113.4, 9);
        expect(degreesOf('Warp amount')[1]).toBeCloseTo(205.2, 9);
        expect(detune.paints.size).toBe(1);
        expect(degreesOf('Detune')[0]).toBeCloseTo(108, 9);
        expect(degreesOf('Detune')[1]).toBeCloseTo(167.4, 9);
    });

    it('follows an edit of the target', async () => {
        renderPanel(MAPPED);

        type('Depth', '10');

        await waitFor(() => expect(spanOf('Level')).toEqual([108, 162]));
    });

    it('takes the arc away when the target loses its depth', async () => {
        renderPanel(MAPPED);

        type('Depth', '0');

        await waitFor(() => expect(arcOf('Level')).toBeNull());
    });

    it('places the default cutoff move by the knob’s own law in a project saved without mappings', () => {
        renderPanel({ macroMappings: undefined });

        fireEvent.click(screen.getByRole('tab', { name: 'Filter' }));

        // 180 Hz and 12 kHz on a logarithmic 20 Hz to 20 kHz sweep.
        expect(spanOf('Cutoff')).toEqual([86, 250]);
    });

    it('draws the default warp move on Amount for the seventh macro and nothing for the first', () => {
        renderPanel({ macroMappings: undefined });
        expect(arcOf('Warp amount')).toBeNull();

        fireEvent.click(rig().getByRole('button', { name: MACRO_LABELS[6] }));

        expect(spanOf('Warp amount')).toEqual([0, 270]);
    });

    it.each([
        ['Warp amount', [68, 203]],
        ['Audio-rate modulation rate', [68, 203]],
        ['Audio-rate modulation depth', [54, 162]],
    ])('draws the chosen macro’s arc on %s', (name, span) => {
        renderPanel(MAPPED);

        fireEvent.click(rig().getByRole('button', { name: MACRO_LABELS[6] }));

        expect(spanOf(name)).toEqual(span);
    });

    it('keeps the arc on Amount while Warp is off and Amount is dimmed', () => {
        renderPanel({ macroMappings: undefined, warpMode: 0 });

        fireEvent.click(rig().getByRole('button', { name: MACRO_LABELS[6] }));

        expect(arcOf('Warp amount')?.parentElement).toHaveClass('opacity-45');
    });

    it('adds no MIDI learn to Amount with its arc', () => {
        renderPanel(MAPPED);
        fireEvent.click(rig().getByRole('button', { name: MACRO_LABELS[6] }));

        fireEvent.contextMenu(knob('Warp amount'));

        expect(midiLearnStore.value?.isLearning ?? false).toBe(false);
        expect(arcOf('Warp amount')).not.toBeNull();
    });

    it('keeps MIDI learn on a knob that has an arc', () => {
        renderPanel(MAPPED);

        fireEvent.contextMenu(knob('Level'));

        expect(midiLearnStore.value?.learningTarget).toEqual({
            targetType: 'fermenterGlobalParam',
            deviceId: DEVICE,
            paramId: 'oscLevel',
        });
        expect(arcOf('Level')).not.toBeNull();
        fireEvent.contextMenu(knob('Level'));
    });
});
