import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { TooltipProvider } from '#/components/ui/tooltip';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { type Track, trackStore } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers, persistBridgedDeviceParameter } from '#/modules/Arrangement/useCases';
import { initEngineDeviceCollaborators, readAudioEngine } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeAppActionBatch,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { bacteriaStore, setBacteriaActiveBand, setBacteriaActiveModule } from '../../../stores/bacteriaStore';
import { bacteriaParameterPersistencePort } from '../../../useCases/bacteriaParameterPersistencePort';
import { BacteriaPanel } from '../BacteriaPanel';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

// The shared setup stubs the tooltip out; the Drive type notes need the real one.
vi.unmock('#/components/ui/tooltip');

const DEVICE_ID = 'bacteria-module';
const TRACK_ID = 'module-track';

const engineWrites = vi.fn<(paramId: string, value: number) => void>();

function observeDeviceController(): void {
    const wire = vi.spyOn(readAudioEngine(), 'setUseCaseDeviceCollaborators');
    initEngineDeviceCollaborators();
    const collaborators = wire.mock.calls[0]?.[0];
    if (!collaborators) {
        throw new Error('Expected the AudioEngine parameter receipt wiring');
    }
    vi.spyOn(readAudioEngine(), 'updateDeviceParam').mockImplementation((trackId, deviceId, paramId, value) => {
        const complete = collaborators.captureParameterWriteReceipt(trackId, deviceId, paramId).begin();
        engineWrites(paramId, value);
        complete();
    });
}

function seed(parameterValues: Record<string, number> = {}): void {
    const track: Track = createTrack({ id: TRACK_ID, name: 'Guitar', kind: 'audio' });
    const devices = [{ id: DEVICE_ID, name: 'Bacteria', type: 'bacteria', bypassed: false, parameterValues }];
    trackStore.set({ tracks: [{ ...track, devices }], selectedTrackId: TRACK_ID, ghostClips: [] });
}

function savedValues(): Record<string, number> {
    flushAutomergeStorageWrites();
    const root = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root');
    const device = root?.tracks.tracks[0]?.devices[0];
    if (!device) {
        throw new Error('Expected the Bacteria device in the project');
    }
    return device.parameterValues;
}

function undoDepth(): number {
    return undoStore.value?.past.length ?? 0;
}

function moduleGroup(name: string): HTMLElement {
    return screen.getByRole('group', { name });
}

function moduleKnob(module: string, name: string): HTMLElement {
    const knob = within(moduleGroup(module)).getByRole('slider', { name });
    Object.defineProperties(knob, {
        setPointerCapture: { configurable: true, value: vi.fn() },
        releasePointerCapture: { configurable: true, value: vi.fn() },
    });
    return knob;
}

function moduleKey(module: string, name: string): HTMLElement {
    return within(moduleGroup(module)).getByRole('button', { name });
}

function moduleScreen(module: string): HTMLElement {
    const picture = moduleGroup(module).querySelector<HTMLElement>('[data-module-screen]');
    if (!picture) {
        throw new Error(`Expected a picture beside ${module}`);
    }
    return picture;
}

/** The lines on the module's screen, to tell one picture from another. */
function drawnLines(module: string): Array<string | null> {
    const lines = moduleScreen(module).querySelectorAll('path[data-role="line"]');
    return Array.from(lines, (line) => line.getAttribute('d'));
}

function startDrag(knob: HTMLElement): void {
    fireEvent.pointerDown(knob, { button: 0, pointerId: 1, clientY: 100 });
    fireEvent.pointerMove(knob, { pointerId: 1, clientY: 75 });
}

function refuseProjectWrites(): void {
    agentProjectRepairStateStore.set({
        audioGraphValid: false,
        detectedRevision: 'repair-revision',
        inspectionAvailable: true,
        projectInvariantsValid: false,
        rawProjectRetained: true,
        repairCandidates: [],
        status: 'repair-required',
    });
}

const notices = vi.fn<(notice: NotifyPayload) => void>();
// One bus for the whole file: `notifyUser` keeps the bus it resolved for its first notice.
const noticeBus = createEventBus<{
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
}>();
noticeBus.on('ui.notify', notices);

/** A later write that lands, so that a write wrongly started before it would have landed too. */
async function landLaterWrite(driveModule: string, paramId: string): Promise<void> {
    fireEvent.click(moduleKey(driveModule, 'Hard clip'));
    await waitFor(() => expect(savedValues()).toHaveProperty(paramId, 1));
}

const MODULES = [
    {
        id: 'distortion',
        module: 'Band 1 Drive',
        values: {
            drive: 63,
            asymmetry: -0.25,
            foldbackThreshold: 0.4,
            bitDepth: 8,
            sampleRateReduce: 4,
            tubeBias: 0.2,
        },
        knobs: [
            ['Drive', '63%'],
            ['Asymmetry', '−25%'],
            ['Threshold', '40%'],
            ['Bits', '8'],
            ['Rate divide', '4×'],
            ['Bias', '20%'],
        ],
    },
    {
        id: 'filter',
        module: 'Band 1 Filter',
        values: {
            filterCutoff: 1200,
            filterResonance: 0.6,
            filterEnvAmount: 0.35,
            filterEnvAttack: 12.5,
            filterEnvRelease: 1500,
        },
        knobs: [
            ['Cutoff', '1.2 kHz'],
            ['Resonance', '60%'],
            ['Envelope', '+35%'],
            ['Attack', '12.5 ms'],
            ['Release', '1.5 s'],
        ],
    },
    {
        id: 'chorus',
        module: 'Band 1 Chorus',
        values: { chorusRate: 3.5, chorusDepth: 0.7, chorusFeedback: -0.5, chorusMix: 0.25 },
        knobs: [
            ['Rate', '3.50 Hz'],
            ['Depth', '70%'],
            ['Feedback', '−50%'],
            ['Mix', '25%'],
        ],
    },
    {
        id: 'phaser',
        module: 'Band 1 Phaser',
        values: { phaserRate: 0.8, phaserDepth: 0.3, phaserFeedback: -0.2, phaserMix: 0.9 },
        knobs: [
            ['Rate', '0.80 Hz'],
            ['Depth', '30%'],
            ['Feedback', '−20%'],
            ['Mix', '90%'],
        ],
    },
    {
        id: 'granular',
        module: 'Band 1 Granular',
        values: { grainSize: 120, grainDensity: 30, grainPosOffset: 250, grainPitch: 2, grainMix: 0.75 },
        knobs: [
            ['Size', '120 ms'],
            ['Density', '30 /s'],
            ['Offset', '250 ms'],
            ['Pitch', '+2.0 st'],
            ['Mix', '75%'],
        ],
    },
    {
        id: 'spectral',
        module: 'Band 1 Spectral',
        values: { spectralBlur: 0.8, spectralMix: 0.1 },
        knobs: [
            ['Blur', '80%'],
            ['Mix', '10%'],
        ],
    },
    {
        id: 'freqShift',
        module: 'Band 1 Shift',
        values: { freqShiftHz: -150, freqShiftMix: 0.6 },
        knobs: [
            ['Shift', '−150 Hz'],
            ['Mix', '60%'],
        ],
    },
    {
        id: 'lofi',
        module: 'Band 1 Lo-Fi',
        values: { lofiAmount: 40, codecArtifact: 0.3, bitDepth: 10, sampleRateReduce: 6 },
        knobs: [
            ['Amount', '40%'],
            ['Codec', '30%'],
            ['Bits', '10'],
            ['Rate divide', '6×'],
        ],
    },
    {
        id: 'convolution',
        module: 'Band 1 Body',
        values: { convolutionMix: 0.45, convolutionSeparation: 0.8 },
        knobs: [
            ['Mix', '45%'],
            ['Spread', '80%'],
        ],
    },
];

describe('Bacteria chosen module', () => {
    beforeEach(async () => {
        bacteriaParameterPersistencePort.configure(persistBridgedDeviceParameter);
        fillAudioEngineToken();
        engineWrites.mockClear();
        notices.mockReset();
        setNotificationEventBus(noticeBus);
        observeDeviceController();
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        const project = runProjectLoadTransaction();
        expect(await project.prepare()).toBe(true);
        expect(project.activate()).toBe(true);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Bacteria chosen module');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' }),
            clear: () => undefined,
        });
        bacteriaStore.set({});
        seed();
    });

    afterEach(() => {
        cleanup();
        agentProjectRepairStateStore.set(null);
        readAudioEngine().setUseCaseDeviceCollaborators(null);
        vi.restoreAllMocks();
        clearHandlerRegistry();
        clearUndoHistory();
        resetActionReplayAuthority();
        bacteriaStore.set({});
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it.each(MODULES)('draws the $module knobs in order with their readings', ({ id, module, values, knobs }) => {
        seed(Object.fromEntries(Object.entries(values).map(([key, value]) => [`band0_${key}`, value])));
        setBacteriaActiveModule(DEVICE_ID, id);
        render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });

        const drawn = within(moduleGroup(module))
            .getAllByRole('slider')
            .map((knob) => [knob.getAttribute('aria-label'), knob.getAttribute('aria-valuetext')]);

        expect(drawn).toEqual(knobs);
    });

    function renderGranularCase(enabled: number, offset: number, pitch: number, freeze: number): HTMLElement {
        const values = {
            band0_granularEnabled: enabled,
            band0_grainPosOffset: offset,
            band0_grainPitch: pitch,
            band0_grainFreeze: freeze,
        };
        seed(values);
        setBacteriaActiveModule(DEVICE_ID, 'granular');
        render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });

        expect(savedValues()).toEqual(values);
        expect(undoDepth()).toBe(0);
        expect(engineWrites).not.toHaveBeenCalled();
        return moduleGroup('Band 1 Granular');
    }

    const GRANULAR_NOTE =
        'At 0 ms, positive Pitch or Freeze can leave too little recorded audio for wet grains. Increase Offset.';

    it.each([
        { enabled: 1, offset: 0, pitch: 7, freeze: 0 },
        { enabled: 1, offset: 0, pitch: 0, freeze: 1 },
    ])('shows the granular note for %j', ({ enabled, offset, pitch, freeze }) => {
        const group = renderGranularCase(enabled, offset, pitch, freeze);
        const icon = within(group).getByRole('button', { name: 'About Offset' });

        fireEvent.keyDown(document.body, { key: 'Tab' });
        act(() => icon.focus());

        expect(icon).toHaveFocus();
        expect(screen.getByRole('tooltip')).toHaveTextContent(GRANULAR_NOTE);
    });

    it.each([
        { enabled: 1, offset: 100, pitch: 7, freeze: 1 },
        { enabled: 1, offset: 0, pitch: 0, freeze: 0 },
        { enabled: 1, offset: 0, pitch: -7, freeze: 0 },
        { enabled: 0, offset: 0, pitch: 7, freeze: 1 },
    ])('omits the granular note for %j', ({ enabled, offset, pitch, freeze }) => {
        const group = renderGranularCase(enabled, offset, pitch, freeze);

        expect(within(group).queryByRole('button', { name: 'About Offset' })).toBeNull();
        expect(screen.queryByText(GRANULAR_NOTE)).toBeNull();
    });

    it('keeps the Offset knob focused when releasing its drag takes the note away', async () => {
        const group = renderGranularCase(1, 0, 7, 0);
        const offset = moduleKnob('Band 1 Granular', 'Offset');
        act(() => offset.focus());
        startDrag(offset);
        expect(within(group).getByRole('button', { name: 'About Offset' })).toBeInTheDocument();

        fireEvent.pointerUp(offset, { pointerId: 1 });

        await waitFor(() => expect(within(group).queryByRole('button', { name: 'About Offset' })).toBeNull());
        expect(savedValues().band0_grainPosOffset).toBeGreaterThan(0);
        expect(offset).toHaveFocus();
        expect(undoDepth()).toBe(1);
    });

    it('dims a Drive knob its type does not use, says why, and still sets it', async () => {
        render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });

        expect(moduleKnob('Band 1 Drive', 'Drive')).not.toHaveAccessibleDescription();
        expect(moduleKnob('Band 1 Drive', 'Asymmetry')).not.toHaveAccessibleDescription();
        expect(moduleKnob('Band 1 Drive', 'Threshold')).toHaveAccessibleDescription('Used by Foldback');
        expect(moduleKnob('Band 1 Drive', 'Bits')).toHaveAccessibleDescription('Used by Bitcrush');
        expect(moduleKnob('Band 1 Drive', 'Rate divide')).toHaveAccessibleDescription('Used by Bitcrush');
        const bias = moduleKnob('Band 1 Drive', 'Bias');
        expect(bias).toHaveAccessibleDescription('Used by Tube');
        expect(bias).not.toHaveAttribute('aria-disabled', 'true');

        fireEvent.keyDown(bias, { key: 'ArrowUp' });
        fireEvent.keyUp(bias, { key: 'ArrowUp' });

        await waitFor(() => expect(savedValues()).toHaveProperty('band0_tubeBias', 0.51));
    });

    it('says what Lo-Fi needs before its Bits and Rate divide do anything', () => {
        setBacteriaActiveModule(DEVICE_ID, 'lofi');
        render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });

        expect(moduleKnob('Band 1 Lo-Fi', 'Bits')).toHaveAccessibleDescription('Needs some Amount');
        expect(moduleKnob('Band 1 Lo-Fi', 'Rate divide')).toHaveAccessibleDescription('Needs some Amount or Codec');

        act(() => seed({ band0_codecArtifact: 0.3 }));

        expect(moduleKnob('Band 1 Lo-Fi', 'Bits')).toHaveAccessibleDescription('Needs some Amount');
        expect(moduleKnob('Band 1 Lo-Fi', 'Rate divide')).not.toHaveAccessibleDescription();
    });

    it('keeps one Bits and one Rate divide between Drive and Lo-Fi', async () => {
        render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });

        const driveBits = moduleKnob('Band 1 Drive', 'Bits');
        fireEvent.keyDown(driveBits, { key: 'ArrowDown' });
        fireEvent.keyUp(driveBits, { key: 'ArrowDown' });
        await waitFor(() => expect(savedValues()).toHaveProperty('band0_bitDepth', 15));
        act(() => setBacteriaActiveModule(DEVICE_ID, 'lofi'));

        expect(moduleKnob('Band 1 Lo-Fi', 'Bits')).toHaveAttribute('aria-valuenow', '15');

        const lofiRateDivide = moduleKnob('Band 1 Lo-Fi', 'Rate divide');
        fireEvent.keyDown(lofiRateDivide, { key: 'ArrowUp' });
        fireEvent.keyUp(lofiRateDivide, { key: 'ArrowUp' });
        await waitFor(() => expect(savedValues()).toHaveProperty('band0_sampleRateReduce', 2));
        act(() => setBacteriaActiveModule(DEVICE_ID, 'distortion'));

        expect(moduleKnob('Band 1 Drive', 'Rate divide')).toHaveAttribute('aria-valuenow', '2');
    });

    it('saves a knob drag once, as one undo step that keeps focus', async () => {
        render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });
        const drive = moduleKnob('Band 1 Drive', 'Drive');
        drive.focus();

        startDrag(drive);
        const dragged = Number(drive.getAttribute('aria-valuenow'));
        expect(dragged).toBeGreaterThan(25);
        expect(savedValues()).toEqual({});
        fireEvent.pointerUp(drive, { pointerId: 1 });

        await waitFor(() => expect(undoDepth()).toBe(1));
        expect(savedValues()).toEqual({ band0_drive: dragged });

        await act(undo);

        expect(savedValues()).toEqual({});
        expect(drive).toHaveAttribute('aria-valuenow', '25');
        expect(drive).toHaveFocus();
        expect(engineWrites).toHaveBeenLastCalledWith('band0_drive', 25);

        await act(redo);

        expect(savedValues()).toEqual({ band0_drive: dragged });
        expect(drive).toHaveAttribute('aria-valuenow', String(dragged));
    });

    it('restores a cancelled drag without saving it', async () => {
        render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });
        const drive = moduleKnob('Band 1 Drive', 'Drive');

        startDrag(drive);
        fireEvent.pointerCancel(drive, { pointerId: 1 });

        expect(drive).toHaveAttribute('aria-valuenow', '25');
        expect(engineWrites).toHaveBeenLastCalledWith('band0_drive', 25);

        await landLaterWrite('Band 1 Drive', 'band0_distortionMode');

        expect(savedValues()).toEqual({ band0_distortionMode: 1 });
        expect(undoDepth()).toBe(1);
    });

    it('restores a knob when the write is refused', async () => {
        render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });
        const drive = moduleKnob('Band 1 Drive', 'Drive');
        const before = drawnLines('Band 1 Drive');
        startDrag(drive);
        expect(drawnLines('Band 1 Drive')).not.toEqual(before);
        refuseProjectWrites();

        fireEvent.pointerUp(drive, { pointerId: 1 });

        await waitFor(() => expect(notices).toHaveBeenCalledWith(expect.objectContaining({ level: 'warning' })));
        await waitFor(() => expect(drive).toHaveAttribute('aria-valuenow', '25'));
        expect(drawnLines('Band 1 Drive')).toEqual(before);
        expect(engineWrites).toHaveBeenLastCalledWith('band0_drive', 25);
        expect(savedValues()).toEqual({});
        expect(undoDepth()).toBe(0);
    });

    it('redraws the picture for a type and for a knob while it is dragged', async () => {
        render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });
        const softClip = drawnLines('Band 1 Drive');

        fireEvent.click(moduleKey('Band 1 Drive', 'Hard clip'));

        await waitFor(() => expect(savedValues()).toHaveProperty('band0_distortionMode', 1));
        expect(drawnLines('Band 1 Drive')).not.toEqual(softClip);
        const hardClip = drawnLines('Band 1 Drive');
        const drive = moduleKnob('Band 1 Drive', 'Drive');

        startDrag(drive);

        expect(drawnLines('Band 1 Drive')).not.toEqual(hardClip);

        fireEvent.pointerCancel(drive, { pointerId: 1 });

        expect(drawnLines('Band 1 Drive')).toEqual(hardClip);
    });

    it('greys the picture while the module is off or Bacteria is bypassed', async () => {
        render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });
        const line = () => moduleScreen('Band 1 Drive').querySelector('path[data-role="line"]');
        expect(line()).toHaveClass('stroke-choice-idle');

        fireEvent.click(moduleKey('Band 1 Drive', 'Drive'));

        await waitFor(() => expect(line()).toHaveClass('stroke-[var(--part-color,var(--color-device-bacteria))]'));

        fireEvent.click(screen.getByRole('button', { name: 'Bypass' }));

        await waitFor(() => expect(line()).toHaveClass('stroke-choice-idle'));
    });

    it('keeps the picture and its frequency labels away from screen readers', () => {
        setBacteriaActiveModule(DEVICE_ID, 'filter');
        render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });

        const picture = moduleScreen('Band 1 Filter');

        expect(picture).toHaveAttribute('aria-hidden', 'true');
        expect(picture).toHaveTextContent('201k20 kHz');
    });

    it('writes a drag to neither band when the band changes under it', async () => {
        render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });
        const drive = moduleKnob('Band 1 Drive', 'Drive');
        startDrag(drive);

        act(() => setBacteriaActiveBand(DEVICE_ID, 1));
        fireEvent.pointerUp(drive, { pointerId: 1 });

        expect(moduleKnob('Band 2 Drive', 'Drive')).toHaveAttribute('aria-valuenow', '25');
        expect(engineWrites).toHaveBeenLastCalledWith('band0_drive', 25);

        await landLaterWrite('Band 2 Drive', 'band1_distortionMode');

        expect(savedValues()).toEqual({ band1_distortionMode: 1 });
        expect(undoDepth()).toBe(1);
    });

    it("draws the other band's own values when the band changes under a drag", () => {
        seed({ band1_drive: 80 });
        render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });
        act(() => setBacteriaActiveBand(DEVICE_ID, 1));
        expect(moduleKnob('Band 2 Drive', 'Drive')).toHaveAttribute('aria-valuenow', '80');
        const secondBand = drawnLines('Band 2 Drive');
        act(() => setBacteriaActiveBand(DEVICE_ID, 0));

        startDrag(moduleKnob('Band 1 Drive', 'Drive'));
        act(() => setBacteriaActiveBand(DEVICE_ID, 1));

        expect(drawnLines('Band 2 Drive')).toEqual(secondBand);
    });

    it('follows the device-wide Drive while the band saves none, through a drag, undo and redo', async () => {
        seed({ drive: 60 });
        render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });
        const drive = moduleKnob('Band 1 Drive', 'Drive');
        expect(drive).toHaveAttribute('aria-valuenow', '60');

        fireEvent.pointerDown(drive, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(drive, { pointerId: 1, clientY: 125 });
        const dragged = Number(drive.getAttribute('aria-valuenow'));
        expect(dragged).toBeLessThan(60);
        fireEvent.pointerUp(drive, { pointerId: 1 });
        await waitFor(() => expect(undoDepth()).toBe(1));
        expect(savedValues()).toEqual({ drive: 60, band0_drive: dragged });

        await act(undo);

        expect(savedValues()).toEqual({ drive: 60 });
        expect(drive).toHaveAttribute('aria-valuenow', '60');
        expect(engineWrites).toHaveBeenLastCalledWith('band0_drive', 60);

        await act(redo);

        expect(savedValues()).toEqual({ drive: 60, band0_drive: dragged });
        expect(drive).toHaveAttribute('aria-valuenow', String(dragged));
        expect(engineWrites).toHaveBeenLastCalledWith('band0_drive', dragged);
    });

    it('saves a reset to the default over a different device-wide value', async () => {
        seed({ drive: 60 });
        render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });
        const drive = moduleKnob('Band 1 Drive', 'Drive');

        fireEvent.doubleClick(drive);

        await waitFor(() => expect(undoDepth()).toBe(1));
        expect(savedValues()).toEqual({ drive: 60, band0_drive: 25 });
        expect(engineWrites).toHaveBeenLastCalledWith('band0_drive', 25);
    });

    it('gives the engine the device-wide value back when a drag is cancelled', async () => {
        seed({ drive: 60 });
        render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });
        const drive = moduleKnob('Band 1 Drive', 'Drive');

        startDrag(drive);
        fireEvent.pointerCancel(drive, { pointerId: 1 });

        expect(drive).toHaveAttribute('aria-valuenow', '60');
        expect(engineWrites).toHaveBeenLastCalledWith('band0_drive', 60);

        await landLaterWrite('Band 1 Drive', 'band0_distortionMode');

        expect(savedValues()).toEqual({ drive: 60, band0_distortionMode: 1 });
        expect(undoDepth()).toBe(1);
    });

    it('records the device-wide Drive as the value a batch write undoes to', async () => {
        seed({ drive: 60 });

        await executeAppActionBatch([
            { type: 'setDeviceParameter', payload: { deviceId: DEVICE_ID, paramId: 'band0_drive', value: 40 } },
        ]);

        expect(undoHistoryStore.value?.past.at(-1)).toMatchObject({
            inverseAction: { payload: { paramId: 'band0_drive', value: 60, deleteParameter: true } },
        });

        await act(undo);

        expect(savedValues()).toEqual({ drive: 60 });
        expect(engineWrites).toHaveBeenLastCalledWith('band0_drive', 60);
    });

    it('gives the engine the device-wide Drive of now when a band edit is undone', async () => {
        seed({ drive: 60 });
        await executeAppAction({
            type: 'setDeviceParameter',
            payload: { deviceId: DEVICE_ID, paramId: 'band0_drive', value: 40 },
        });
        act(() => seed({ drive: 80, band0_drive: 40 }));

        await act(undo);

        expect(savedValues()).toEqual({ drive: 80 });
        expect(engineWrites).toHaveBeenLastCalledWith('band0_drive', 80);
    });

    it('cancels a drag when the device-wide Drive it started from changes', async () => {
        seed({ drive: 60 });
        render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });
        const drive = moduleKnob('Band 1 Drive', 'Drive');
        startDrag(drive);

        act(() => seed({ drive: 80 }));
        expect(engineWrites).toHaveBeenLastCalledWith('band0_drive', 80);

        engineWrites.mockClear();
        fireEvent.pointerMove(drive, { pointerId: 1, clientY: 100 });
        fireEvent.pointerUp(drive, { pointerId: 1 });

        expect(engineWrites).not.toHaveBeenCalledWith('band0_drive', 60);
        expect(drive).toHaveAttribute('aria-valuenow', '80');

        await landLaterWrite('Band 1 Drive', 'band0_distortionMode');

        expect(savedValues()).toEqual({ drive: 80, band0_distortionMode: 1 });
        expect(undoDepth()).toBe(1);
    });

    it('gives the engine the device-wide type back when a type choice is undone', async () => {
        seed({ filterMode: 2 });
        setBacteriaActiveModule(DEVICE_ID, 'filter');
        render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });
        const bandpass = moduleKey('Band 1 Filter', 'Bandpass');
        expect(bandpass).toHaveAttribute('aria-pressed', 'true');

        fireEvent.click(moduleKey('Band 1 Filter', 'Notch'));
        await waitFor(() => expect(undoDepth()).toBe(1));
        expect(engineWrites).toHaveBeenLastCalledWith('band0_filterMode', 3);

        await act(undo);

        expect(savedValues()).toEqual({ filterMode: 2 });
        expect(engineWrites).toHaveBeenLastCalledWith('band0_filterMode', 2);
        expect(bandpass).toHaveAttribute('aria-pressed', 'true');
    });

    it.each([
        { id: 'distortion', module: 'Band 1 Drive', key: 'Drive', paramId: 'band0_distortionEnabled', value: 1 },
        { id: 'distortion', module: 'Band 1 Drive', key: 'Tube', paramId: 'band0_distortionMode', value: 5 },
        { id: 'filter', module: 'Band 1 Filter', key: 'Notch', paramId: 'band0_filterMode', value: 3 },
        { id: 'granular', module: 'Band 1 Granular', key: 'Freeze', paramId: 'band0_grainFreeze', value: 1 },
        { id: 'spectral', module: 'Band 1 Spectral', key: 'Freeze', paramId: 'band0_spectralFreeze', value: 1 },
        { id: 'convolution', module: 'Band 1 Body', key: 'Wood', paramId: 'band0_convolutionIr', value: 1 },
    ])('makes $key in $module one undo step each way', async ({ id, module, key, paramId, value }) => {
        setBacteriaActiveModule(DEVICE_ID, id);
        render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });
        const control = moduleKey(module, key);
        control.focus();
        expect(control).toHaveAttribute('aria-pressed', 'false');

        fireEvent.click(control);

        await waitFor(() => expect(undoDepth()).toBe(1));
        expect(savedValues()).toEqual({ [paramId]: value });
        expect(control).toHaveAttribute('aria-pressed', 'true');

        await act(undo);

        expect(savedValues()).toEqual({});
        expect(control).toHaveAttribute('aria-pressed', 'false');
        expect(control).toHaveFocus();

        await act(redo);

        expect(savedValues()).toEqual({ [paramId]: value });
        expect(control).toHaveAttribute('aria-pressed', 'true');
    });

    it.each([
        { name: 'Breakdown', note: 'Sounds like Soft clip for now.' },
        { name: 'Custom', note: 'Plays the Drive curve from Shapes. Sounds like Soft clip until you draw one.' },
    ])('gives $name its note when the keyboard reaches it', async ({ name, note }) => {
        render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });
        const segment = moduleKey('Band 1 Drive', name);
        expect(screen.queryByRole('tooltip')).toBeNull();

        fireEvent.focus(segment);

        expect(await screen.findByRole('tooltip')).toHaveTextContent(note);
        expect(segment).toHaveAccessibleDescription(note);
    });

    it('gives the chosen module the chosen band’s colour', () => {
        seed({ bandCount: 2 });
        render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });
        expect(moduleGroup('Band 1 Drive')).toHaveClass('[--part-color:var(--color-part-yellow-green)]');

        act(() => setBacteriaActiveBand(DEVICE_ID, 1));

        expect(moduleGroup('Band 2 Drive')).toHaveClass('[--part-color:var(--color-part-mint)]');
        expect(moduleGroup('Band 2 Drive')).not.toHaveClass('[--part-color:var(--color-part-yellow-green)]');
    });

    it('gives Soft clip no note', () => {
        render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });
        const softClip = moduleKey('Band 1 Drive', 'Soft clip');

        fireEvent.focus(softClip);

        expect(screen.queryByRole('tooltip')).toBeNull();
        expect(softClip).not.toHaveAccessibleDescription();
    });

    it('still chooses Custom, note and all', async () => {
        render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });

        fireEvent.click(moduleKey('Band 1 Drive', 'Custom'));

        await waitFor(() => expect(undoDepth()).toBe(1));
        expect(savedValues()).toEqual({ band0_distortionMode: 8 });
    });

    it('writes nothing when the chosen type is chosen again', async () => {
        render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });
        const softClip = moduleKey('Band 1 Drive', 'Soft clip');
        expect(softClip).toHaveAttribute('aria-pressed', 'true');

        fireEvent.click(softClip);
        await landLaterWrite('Band 1 Drive', 'band0_distortionMode');

        expect(undoDepth()).toBe(1);
        expect(engineWrites.mock.calls).toEqual([['band0_distortionMode', 1]]);
    });

    it('puts a module key back when the write is refused', async () => {
        render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });
        const drive = moduleKey('Band 1 Drive', 'Drive');
        refuseProjectWrites();

        fireEvent.click(drive);

        expect(drive).toHaveAttribute('aria-pressed', 'true');
        await waitFor(() => expect(notices).toHaveBeenCalledWith(expect.objectContaining({ level: 'warning' })));
        await waitFor(() => expect(drive).toHaveAttribute('aria-pressed', 'false'));
        expect(savedValues()).toEqual({});
        expect(undoDepth()).toBe(0);
    });

    it('ends off when a module key is pressed twice before the first write lands', async () => {
        render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });
        const drive = moduleKey('Band 1 Drive', 'Drive');

        fireEvent.click(drive);
        fireEvent.click(drive);

        await waitFor(() => expect(undoDepth()).toBe(2));
        expect(savedValues()).toEqual({ band0_distortionEnabled: 0 });
        expect(engineWrites).toHaveBeenLastCalledWith('band0_distortionEnabled', 0);
        expect(drive).toHaveAttribute('aria-pressed', 'false');
    });

    it('writes the second choice when the first is refused', async () => {
        notices.mockImplementation(() => agentProjectRepairStateStore.set(null));
        render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });
        refuseProjectWrites();

        fireEvent.click(moduleKey('Band 1 Drive', 'Hard clip'));
        fireEvent.click(moduleKey('Band 1 Drive', 'Foldback'));

        await waitFor(() => expect(undoDepth()).toBe(1));
        expect(savedValues()).toEqual({ band0_distortionMode: 2 });
        expect(moduleKey('Band 1 Drive', 'Foldback')).toHaveAttribute('aria-pressed', 'true');
    });

    it('shows, speaks and moves a saved fraction of Bits as the whole number the engine plays', async () => {
        seed({ band0_bitDepth: 15.9, band0_distortionMode: 4 });
        render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });
        const bits = moduleKnob('Band 1 Drive', 'Bits');

        expect(bits).toHaveAttribute('aria-valuenow', '15');
        expect(bits).toHaveAttribute('aria-valuetext', '15');
        expect(savedValues()).toEqual({ band0_bitDepth: 15.9, band0_distortionMode: 4 });

        fireEvent.keyDown(bits, { key: 'ArrowUp', shiftKey: true });
        fireEvent.keyUp(bits, { key: 'ArrowUp', shiftKey: true });

        await waitFor(() => expect(savedValues()).toHaveProperty('band0_bitDepth', 16));
        expect(undoDepth()).toBe(1);
    });

    it.each(['Bits', 'Rate divide'])('lands a fine drag of %s on a whole number', async (name) => {
        seed({ band0_distortionMode: 4 });
        render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });
        const knob = moduleKnob('Band 1 Drive', name);
        const start = Number(knob.getAttribute('aria-valuenow'));

        fireEvent.pointerDown(knob, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(knob, { pointerId: 1, clientY: -63, shiftKey: true });
        const dragged = Number(knob.getAttribute('aria-valuenow'));
        fireEvent.pointerUp(knob, { pointerId: 1 });

        expect(dragged).toBeGreaterThan(start);
        expect(Number.isInteger(dragged)).toBe(true);
        await waitFor(() => expect(undoDepth()).toBe(1));
    });

    it('shows fine-step precision visibly and in aria-valuetext across Shift+Arrow and Shift+drag', async () => {
        seed({ band0_chorusMix: 0.25 });
        setBacteriaActiveModule(DEVICE_ID, 'chorus');
        render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });
        const mix = moduleKnob('Band 1 Chorus', 'Mix');
        const valueLine = mix.parentElement?.lastElementChild as HTMLElement;

        expect(mix).toHaveAttribute('aria-valuetext', '25%');
        expect(valueLine.textContent).toBe('25%');

        fireEvent.keyDown(mix, { key: 'ArrowUp', shiftKey: true });
        fireEvent.keyUp(mix, { key: 'ArrowUp', shiftKey: true });

        expect(mix).toHaveAttribute('aria-valuetext', '25.1%');
        expect(valueLine.textContent).toBe('25.1%');

        fireEvent.pointerDown(mix, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(mix, { pointerId: 1, clientY: 97, shiftKey: true });
        fireEvent.pointerUp(mix, { pointerId: 1 });

        expect(mix).toHaveAttribute('aria-valuetext', '25.3%');
        expect(valueLine.textContent).toBe('25.3%');
        await waitFor(() => expect(savedValues()).toHaveProperty('band0_chorusMix', 0.253));
    });
});
