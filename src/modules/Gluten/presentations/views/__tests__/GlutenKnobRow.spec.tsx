import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { TooltipProvider } from '#/components/ui/tooltip';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, sanitizeTrackSnapshot, type Track, trackStore } from '#/modules/Arrangement/stores';
import { configureAudioDeviceRuntimeSink } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, undoHistoryStore } from '#/modules/Command/stores';
import { clearUndoHistory, registerProductionCommandHandlers, undo } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';

import { GLUTEN_TOPOLOGY_GAPS } from '../../../models/GlutenTopologyGating';
import { glutenMeterStore, glutenStore } from '../../../stores/glutenStore';
import { GlutenPanel } from '../GlutenPanel';

// The shared setup stubs the tooltip out; these cases observe the real one.
vi.unmock('#/components/ui/tooltip');

const updateDeviceParam = vi.hoisted(() =>
    vi.fn<(trackId: string, deviceId: string, key: string, value: number) => void>()
);

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    updateDeviceParam,
}));

/** The engine's number for each type. */
const TOPOLOGY_VALUES = { vca: 0, opto: 1, fet: 2, diode: 3 } as const;

const START = {
    topology: 0,
    attack: 10,
    release: 300,
    amount: 50,
    range: 15,
    makeup: 0,
    mix: 0.5,
    autoRelease: 1,
    autoMakeup: 0,
};

function savedValues(): Record<string, number> {
    const track = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root')?.tracks.tracks[0];
    if (!track?.devices[0]) {
        throw new Error('Expected the committed Gluten device');
    }
    return track.devices[0].parameterValues;
}

function renderPanel(parameterValues: Partial<typeof START> = {}): void {
    trackStore.set({
        ...defaultTrackState,
        tracks: sanitizeTrackSnapshot({
            tracks: [
                {
                    id: 'track',
                    name: 'Compressor',
                    kind: 'audio',
                    devices: [
                        {
                            id: 'a',
                            name: 'Gluten',
                            type: 'gluten',
                            bypassed: false,
                            parameterValues: { ...START, ...parameterValues },
                        },
                    ],
                },
            ],
        }).tracks,
    });
    flushAutomergeStorageWrites();
    render(<GlutenPanel deviceId="a" />, { wrapper: TooltipProvider });
}

function knob(name: string): HTMLElement {
    return screen.getByRole('slider', { name });
}

function key(name: string): HTMLElement {
    return screen.getByRole('button', { name });
}

function reading(element: HTMLElement): number {
    return Number(element.getAttribute('aria-valuenow'));
}

/** Drags a knob up by `pixels` and leaves the pointer down. */
function dragUp(element: HTMLElement, pixels: number): void {
    fireEvent.pointerDown(element, { button: 0, pointerId: 1, clientY: 300 });
    fireEvent.pointerMove(element, { pointerId: 1, clientY: 300 - pixels });
}

beforeEach(async () => {
    configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
    fillCommandRegisteredPorts();
    fillCrdtDocumentRegisteredPorts();
    updateDeviceParam.mockClear();
    clearUndoHistory();
    configureAutomergeStoragePort(null);
    setProjectIdentityTransitionDependencies({ leaveCollaborationSession: async () => {} });
    const transition = runProjectLoadTransaction();
    expect(await transition.prepare()).toBe(true);
    expect(transition.activate()).toBe(true);
    resetCrdtProjectAuthority('gluten-knob-row');
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    registerProjectSlotProjections();
    clearHandlerRegistry();
    registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
    glutenStore.set({});
    glutenMeterStore.set({});
});

afterEach(() => {
    cleanup();
    clearHandlerRegistry();
    trackStore.set({ ...defaultTrackState, tracks: [] });
    flushAutomergeStorageWrites();
    removeCrdtDoc('root');
    configureAutomergeStoragePort(null);
    glutenStore.set({});
    clearUndoHistory();
});

describe('a knob of the row under the level display', () => {
    it.each([
        ['Attack', 'attack'],
        ['Release', 'release'],
        ['Amount', 'amount'],
        ['Range', 'range'],
        ['Makeup', 'makeup'],
        ['Mix', 'mix'],
    ] as const)('lets %s be heard while dragged and saves it once on release', async (name, param) => {
        renderPanel();
        const control = knob(name);
        updateDeviceParam.mockClear();

        dragUp(control, 30);
        const dragged = reading(control);

        expect(dragged).toBeGreaterThan(START[param]);
        await waitFor(() => expect(updateDeviceParam).toHaveBeenLastCalledWith('track', 'a', param, dragged));
        expect(savedValues()[param]).toBe(START[param]);
        expect(undoHistoryStore.value?.past ?? []).toHaveLength(0);

        fireEvent.pointerUp(control, { pointerId: 1 });

        await waitFor(() => expect(savedValues()[param]).toBe(dragged));
        expect(undoHistoryStore.value?.past).toHaveLength(1);

        await act(() => undo());

        expect(savedValues()[param]).toBe(START[param]);
        expect(reading(control)).toBe(START[param]);
    });

    // A straight travel would put these at 35 ms and about 1.3 s.
    it.each([
        ['Attack', 24, 28],
        ['Release', 480, 540],
    ])('turns %s by ratio rather than by amount', (name, low, high) => {
        renderPanel();

        dragUp(knob(name), 15);

        expect(reading(knob(name))).toBeGreaterThan(low);
        expect(reading(knob(name))).toBeLessThan(high);
    });

    it.each([
        ['vca', 0.1],
        ['fet', 0.01],
    ] as const)('steps Attack on %s by %s ms', (topology, step) => {
        renderPanel({ topology: TOPOLOGY_VALUES[topology], attack: 1 });

        fireEvent.keyDown(knob('Attack'), { key: 'ArrowUp' });

        // Steps count from the shortest time, 0.02 ms.
        const steps = Math.round((1 + step - 0.02) / step);
        expect(reading(knob('Attack'))).toBeCloseTo(0.02 + steps * step, 6);
    });

    it('moves a FET attack off its shortest time with a short drag', () => {
        renderPanel({ topology: TOPOLOGY_VALUES.fet, attack: 0.02 });

        dragUp(knob('Attack'), 8);

        expect(reading(knob('Attack'))).toBeGreaterThan(0.02);
    });

    it('reads Range as a span, Amount as a share and a short attack with its decimal', () => {
        renderPanel({ attack: 1.2 });

        expect(knob('Range')).toHaveAttribute('aria-valuetext', '15.0 dB');
        expect(knob('Amount')).toHaveAttribute('aria-valuetext', '50%');
        expect(knob('Attack')).toHaveAttribute('aria-valuetext', '1.2 ms');
    });

    // The printed line under a knob, which a screen reader does not read.
    function printed(name: string): string {
        return knob(name).parentElement?.lastElementChild?.textContent ?? '';
    }

    // Attack's steps count from its shortest time, 0.02 ms, so a step from 10 lands on 10.12.
    it.each([
        ['Attack', 'vca', { attack: 10 }, ['10.12 ms', '10.22 ms'], ['10 ms', '10 ms']],
        ['Release', 'vca', { release: 1000 }, ['1.001 s', '1.002 s'], ['1.00 s', '1.00 s']],
        ['Attack', 'fet', { attack: 0.5 }, ['510 µs', '520 µs'], ['510 µs', '520 µs']],
    ] as const)('speaks every step of %s on %s', (name, topology, start, spoken, shown) => {
        renderPanel({ ...start, topology: TOPOLOGY_VALUES[topology] });

        for (const [index, text] of spoken.entries()) {
            fireEvent.keyDown(knob(name), { key: 'ArrowUp' });

            expect(knob(name)).toHaveAttribute('aria-valuetext', text);
            expect(printed(name)).toBe(shown[index]);
        }
    });
});

describe('the two automatic keys', () => {
    it.each([
        ['Auto release', 'autoRelease'],
        ['Auto gain', 'autoMakeup'],
    ] as const)('switches %s by pointer and from the keyboard, one undo step each', async (name, param) => {
        renderPanel();
        const pressed = String(START[param] === 1);

        expect(key(name)).toHaveAttribute('aria-pressed', pressed);
        fireEvent.click(key(name));
        await waitFor(() => expect(savedValues()[param]).toBe(1 - START[param]));
        expect(undoHistoryStore.value?.past).toHaveLength(1);

        // A native button turns Enter and Space into a click with no pointer count, which jsdom does not do itself.
        key(name).focus();
        expect(key(name)).toHaveFocus();
        expect(key(name)).toHaveProperty('type', 'button');
        fireEvent.click(key(name), { detail: 0 });

        await waitFor(() => expect(savedValues()[param]).toBe(START[param]));
        expect(undoHistoryStore.value?.past).toHaveLength(2);
        expect(key(name)).toHaveAttribute('aria-pressed', pressed);
    });
});

// jsdom lays nothing out, so this holds the display classes: an inline key adds line spacing under itself.
describe('the box of an automatic key', () => {
    it.each(['Auto release', 'Auto gain'])('lays %s out as a block', (name) => {
        renderPanel();

        expect(key(name)).toHaveClass('flex');
        expect(key(name)).not.toHaveClass('inline-flex');
    });
});

const ROW_CONTROLS = [
    { param: 'attack', locate: () => knob('Attack'), isKey: false },
    { param: 'release', locate: () => knob('Release'), isKey: false },
    { param: 'amount', locate: () => knob('Amount'), isKey: false },
    { param: 'range', locate: () => knob('Range'), isKey: false },
    { param: 'makeup', locate: () => knob('Makeup'), isKey: false },
    { param: 'mix', locate: () => knob('Mix'), isKey: false },
    { param: 'autoRelease', locate: () => key('Auto release'), isKey: true },
    { param: 'autoMakeup', locate: () => key('Auto gain'), isKey: true },
];

describe('a dimmed control of the row', () => {
    it.each(GLUTEN_TOPOLOGY_GAPS)('says why on $topology and changes nothing', (gap) => {
        renderPanel({ topology: TOPOLOGY_VALUES[gap.topology] });
        const inert = new Set(gap.params.map((entry) => String(entry.paramKey)));
        const before = structuredClone(glutenStore.value?.a?.patch);
        updateDeviceParam.mockClear();

        for (const { param, locate, isKey } of ROW_CONTROLS) {
            const control = locate();
            if (!inert.has(param)) {
                expect(control, param).not.toHaveAttribute('aria-disabled');
                continue;
            }
            expect(control, param).toHaveAttribute('aria-disabled', 'true');
            expect(control, param).toHaveAccessibleDescription(/.{41,}/);
            expect(control, param).not.toHaveAttribute('title');
            control.focus();
            expect(control, param).toHaveFocus();
            if (isKey) {
                fireEvent.click(control);
            } else {
                fireEvent.keyDown(control, { key: 'ArrowUp' });
                dragUp(control, 30);
                fireEvent.pointerUp(control, { pointerId: 1 });
            }
        }

        expect(glutenStore.value?.a?.patch).toEqual(before);
        expect(updateDeviceParam).not.toHaveBeenCalled();
        expect(undoHistoryStore.value?.past ?? []).toHaveLength(0);
    });

    it('shows its reason when the keyboard reaches a dimmed key', async () => {
        renderPanel({ topology: TOPOLOGY_VALUES.diode });
        expect(screen.queryByRole('tooltip')).toBeNull();

        fireEvent.focus(key('Auto release'));

        expect(await screen.findByRole('tooltip')).toHaveTextContent('Diode');
    });
});

describe('the Dynamics tab panel', () => {
    it('owns the overview while it is empty, and lets go of it on another tab', () => {
        renderPanel();
        const overview = screen.getByRole('region', { name: 'Gluten dynamics overview' });
        const panel = screen.getByRole('tabpanel', { name: 'Dynamics' });

        expect(panel).toHaveAttribute('aria-owns', overview.id);
        expect(panel).toBeEmptyDOMElement();
        // Out of the column, so that it adds no gap under the overview.
        expect(panel).toHaveClass('absolute');

        fireEvent.click(within(screen.getByRole('tablist')).getByRole('tab', { name: 'Routing' }));

        const routing = screen.getByRole('tabpanel', { name: 'Routing' });
        expect(routing).not.toHaveAttribute('aria-owns');
        expect(routing).not.toHaveClass('absolute');
        expect(within(routing).getByRole('slider', { name: 'Link' })).toBeVisible();
    });
});

describe('the Gluten tab panel', () => {
    function chooseTab(name: string): void {
        fireEvent.click(within(screen.getByRole('tablist')).getByRole('tab', { name }));
    }

    it('holds the overview and its knobs on Dynamics, and the chosen section on another tab', () => {
        renderPanel();
        const panel = screen.getByRole('tabpanel', { name: 'Dynamics' });
        const overview = within(panel).getByRole('region', { name: 'Gluten dynamics overview' });

        for (const name of ['Threshold', 'Attack', 'Mix']) {
            expect(within(overview).getByRole('slider', { name })).toBeVisible();
        }

        chooseTab('Routing');

        expect(screen.getByRole('tabpanel', { name: 'Routing' })).toBe(panel);
        expect(panel).toContainElement(overview);
        expect(within(panel).getByRole('slider', { name: 'Link' })).toBeVisible();
    });

    it('scrolls to the chosen section itself, and back to the top for Dynamics', () => {
        renderPanel();
        const workspace = screen.getByRole('region', { name: 'Gluten workspace' });
        const panel = screen.getByRole('tabpanel', { name: 'Dynamics' });
        // The section stands below the view; the panel around it starts above it.
        const rects = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
            if (this === workspace) {
                return new DOMRect(0, 100, 300, 200);
            }
            const isSection = this.parentElement === panel && this.textContent?.includes('Stereo routing');
            return new DOMRect(0, isSection ? 350 : 0, 300, 400);
        });
        workspace.scrollTop = 30;

        chooseTab('Routing');

        expect(workspace.scrollTop).toBe(280);

        chooseTab('Dynamics');

        expect(workspace.scrollTop).toBe(0);
        rects.mockRestore();
    });

    /** Chooses Routing and stands its section at `sectionTop` in a workspace from 100 to 300. */
    function placeRoutingSection(sectionTop: number): HTMLElement {
        renderPanel();
        const workspace = screen.getByRole('region', { name: 'Gluten workspace' });
        chooseTab('Routing');
        const section = screen.getByRole('tabpanel', { name: 'Routing' }).lastElementChild;
        if (!section) {
            throw new Error('Expected the Routing section');
        }
        vi.spyOn(workspace, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 300, 200));
        vi.spyOn(section, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, sectionTop, 300, 400));
        workspace.scrollTop = 30;
        return workspace;
    }

    it('scrolls back to its section when the chosen tab is chosen again', () => {
        const workspace = placeRoutingSection(350);

        chooseTab('Routing');

        expect(workspace.scrollTop).toBe(280);
    });

    // The readings stick over the foot of the workspace only while it sets a scroll padding for them.
    it.each([
        ['66px', 250, 180],
        ['66px', 187, 117],
        ['66px', 186, 30],
        ['', 250, 30],
        ['auto', 252, 30],
        ['auto', 253, 183],
    ])('with a scroll padding of "%s", a section at %s leaves the scroll at %s', (padding, sectionTop, scrollTop) => {
        const workspace = placeRoutingSection(sectionTop);
        // jsdom does not resolve the stylesheet, so the padding stands on the element.
        workspace.style.setProperty('scroll-padding-bottom', padding);

        chooseTab('Routing');

        expect(workspace.scrollTop).toBe(scrollTop);
    });
});

describe('the travel of a knob of the row', () => {
    // Away from every default, so that a reset has something to change.
    const MOVED = { attack: 1, release: 900, amount: 20, range: 40, makeup: 6, mix: 0.5 };

    it.each([
        ['vca', 'Attack', 0.02, 250, 10],
        ['vca', 'Release', 25, 5000, 300],
        ['vca', 'Amount', 0, 100, 50],
        ['vca', 'Range', 0, 60, 15],
        ['vca', 'Makeup', -12, 24, 0],
        ['vca', 'Mix', 0, 1, 1],
        ['fet', 'Attack', 0.02, 2, 2],
        ['diode', 'Attack', 0.5, 30, 10],
    ] as const)('on %s runs %s from %s to %s and resets it to %s', (topology, name, min, max, reset) => {
        renderPanel({ ...MOVED, topology: TOPOLOGY_VALUES[topology] });
        const control = knob(name);

        expect(control).toHaveAttribute('aria-valuemin', String(min));
        expect(control).toHaveAttribute('aria-valuemax', String(max));
        expect(reading(control)).not.toBe(reset);

        fireEvent.doubleClick(control);

        expect(reading(control)).toBe(reset);
    });

    it.each([
        ['opto', 'Attack'],
        ['opto', 'Release'],
        ['opto', 'Range'],
        ['fet', 'Range'],
        ['diode', 'Release'],
        ['diode', 'Range'],
    ] as const)('on %s writes nothing for a dimmed %s by double-click, Home or End', (topology, name) => {
        renderPanel({ ...MOVED, topology: TOPOLOGY_VALUES[topology] });
        const control = knob(name);
        const before = structuredClone(glutenStore.value?.a?.patch);
        updateDeviceParam.mockClear();
        expect(control).toHaveAttribute('aria-disabled', 'true');

        fireEvent.doubleClick(control);
        fireEvent.keyDown(control, { key: 'Home' });
        fireEvent.keyDown(control, { key: 'End' });

        expect(glutenStore.value?.a?.patch).toEqual(before);
        expect(updateDeviceParam).not.toHaveBeenCalled();
        expect(undoHistoryStore.value?.past ?? []).toHaveLength(0);
    });
});
