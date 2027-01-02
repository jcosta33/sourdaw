import { render, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { useStore } from '#/infra/store/useStore';
import { executeAppActionBatch, executeUserAppAction, generateGroupId } from '#/modules/Command/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    ALGORITHM_MAP,
    DEFAULT_PARAMS,
    PARAM_MAP,
    expandSpacePreset,
    type ProofChamberEngineState,
} from '../../../models/ProofChamberState';
import { hydrateChamberStateFromProject } from '../../../useCases/proofChamber/hydrateChamberStateFromProject';
import { updateChamberEngine } from '../../../useCases/proofChamber/updateChamberEngine';
import { ProofChamberPanel } from '../ProofChamberPanel';
import { useDutchOvenDecay } from '../useDutchOvenDecay';

function fullDeckFixture(defaultValue: unknown): unknown {
    if (typeof defaultValue === 'object' && defaultValue !== null && 'instances' in defaultValue) {
        return {
            activeInstanceId: 'test-device',
            instances: {
                'test-device': {
                    id: 'test-device',
                    isBypassed: false,
                    engineState: { ...DEFAULT_PARAMS },
                },
            },
        };
    }
    return defaultValue;
}

// Mock dependencies
vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn((_store: unknown, defaultValue: unknown) => fullDeckFixture(defaultValue)),
}));

vi.mock('#/modules/Command/useCases', () => ({
    isAppActionConflictError: vi.fn(() => false),
    commitUndoEntry: vi.fn(),
    createUndoEntry: vi.fn(),
    getExecutableAppActionEffect: vi.fn(() => null),
    // Unread graph stub: disclosure's project-identity import also reaches reset helpers.
    resetActionReplayAuthority: vi.fn(),
    describeAppActionRefusal: vi.fn(),
    isAppActionAdmissionRefusal: vi.fn(),
    executeAppAction: vi.fn(),
    executeUserAppAction: vi.fn(),
    executeAppActionBatch: vi.fn(() => Promise.resolve({ status: 'committed', actions: [] })),
    generateGroupId: vi.fn(() => 'group-test'),
    pushUndoEntry: vi.fn(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

vi.mock('../../../stores/chamberStore', () => ({
    chamberStore: { name: 'chamberStore' },
}));
vi.mock('../../../useCases/proofChamber/registerChamberInstance', () => ({
    registerChamberInstance: vi.fn(),
}));
vi.mock('../../../useCases/proofChamber/updateChamberEngine', () => ({
    updateChamberEngine: vi.fn(),
}));
vi.mock('../../../useCases/proofChamber/hydrateChamberStateFromProject', () => ({
    hydrateChamberStateFromProject: vi.fn(),
}));
vi.mock('../../../useCases/proofChamber/decodeImpulseResponse', () => ({
    decodeImpulseResponse: vi.fn(() =>
        Promise.resolve({ data: new Float32Array(2), channels: 1, sampleRate: 48000, waveform: [0.5] })
    ),
}));

vi.mock('../useDutchOvenDecay', () => ({
    useDutchOvenDecay: vi.fn(() => ({ kind: 'waiting' })),
}));

function algorithmChip(label: string): HTMLElement {
    return within(screen.getByRole('group', { name: 'Reverb algorithm' })).getByRole('button', { name: label });
}

/** Shows the panel an engine state that differs from the defaults. */
function showEngineState(overrides: Partial<ProofChamberEngineState>): void {
    const engineState: ProofChamberEngineState = { ...DEFAULT_PARAMS, ...overrides };
    const chamberState = {
        activeInstanceId: 'test-device',
        instances: { 'test-device': { id: 'test-device', isBypassed: false, engineState } },
    };
    vi.mocked(useStore).mockImplementation((_store, defaultValue) => {
        if (typeof defaultValue === 'object' && defaultValue !== null && 'instances' in defaultValue) {
            return chamberState;
        }
        return fullDeckFixture(defaultValue);
    });
}

function openPresets(): HTMLElement {
    fireEvent.click(screen.getByRole('button', { name: 'Presets' }));
    return screen.getByRole('dialog', { name: 'Dutch Oven presets' });
}

function choosePreset(name: string): void {
    fireEvent.click(within(openPresets()).getByRole('button', { name }));
}

function viewTab(name: 'Reverb' | 'Signal flow'): HTMLElement {
    return within(screen.getByRole('tablist', { name: 'Dutch Oven sections' })).getByRole('tab', { name });
}

describe('ProofChamberPanel', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        // `clearAllMocks` clears recorded calls, not implementations, so a
        // `mockReturnValue` from one test would otherwise decide what every
        // later test's panel renders.
        vi.mocked(useStore).mockImplementation((_store, defaultValue) => fullDeckFixture(defaultValue));
        vi.mocked(useDutchOvenDecay).mockReturnValue({ kind: 'waiting' });
        // The engine-write harness below replaces `updateChamberEngine` with a
        // store simulation; drop it so a later test never writes into an
        // earlier test's seeded state.
        vi.mocked(updateChamberEngine).mockReset();
    });

    it('keeps the algorithm and all six core controls available without a detail tier', () => {
        render(<ProofChamberPanel deviceId="test-device" />);

        const algorithm = screen.getByRole('group', { name: 'Reverb algorithm' });
        expect(within(algorithm).getByRole('button', { name: 'Plate', pressed: true })).toBeVisible();
        for (const name of ['Size', 'Decay', 'Mix', 'Pre-delay', 'Width', 'Early/Late']) {
            expect(screen.getByRole('slider', { name })).toBeVisible();
        }
        expect(screen.queryByRole('group', { name: 'Effect control detail' })).not.toBeInTheDocument();
    });

    it('opens on the Reverb view and shows only the view its tab chooses', () => {
        render(<ProofChamberPanel deviceId="test-device" />);
        const algorithm = screen.getByRole('group', { name: 'Reverb algorithm' });
        const tailView = screen.getByRole('region', { name: 'Tail view' });
        const diagram = screen.getByRole('img', {
            name: 'Two tank halves feeding each other over time, with both outputs',
            hidden: true,
        });

        expect(viewTab('Reverb')).toHaveAttribute('aria-selected', 'true');
        expect(screen.getByRole('tabpanel', { name: 'Reverb' })).toBeVisible();
        expect(algorithm).toBeVisible();
        expect(tailView).toBeVisible();
        expect(diagram).not.toBeVisible();

        fireEvent.click(viewTab('Signal flow'));

        const signalFlow = screen.getByRole('tabpanel', { name: 'Signal flow' });
        expect(viewTab('Signal flow')).toHaveAttribute('aria-selected', 'true');
        expect(viewTab('Signal flow')).toHaveAttribute('aria-controls', signalFlow.id);
        expect(viewTab('Reverb')).toHaveAttribute('aria-selected', 'false');
        expect(algorithm).toBeVisible();
        expect(tailView).not.toBeVisible();
        expect(diagram).toBeVisible();
        expect(screen.getByText('Each pass')).toBeVisible();
        expect(within(signalFlow).getByRole('region', { name: 'Start' })).toBeVisible();
        expect(within(signalFlow).getByRole('region', { name: 'Diffusers' })).toBeVisible();
        expect(within(signalFlow).getByRole('region', { name: 'Feedback' })).toBeVisible();
        expect(within(signalFlow).getByRole('button', { name: 'Choose file' })).toBeVisible();
        expect(within(signalFlow).getByText('Preview only, not in the sound')).toBeVisible();

        fireEvent.click(viewTab('Reverb'));

        expect(algorithm).toBeVisible();
        expect(tailView).toBeVisible();
        expect(diagram).not.toBeVisible();
    });

    it('keeps a loaded impulse file while the Reverb view shows', async () => {
        const { container } = render(<ProofChamberPanel deviceId="test-device" />);
        fireEvent.click(viewTab('Signal flow'));
        const input = container.querySelector('input[type="file"]');
        if (!(input instanceof HTMLInputElement)) {
            throw new TypeError('The impulse response file input is missing');
        }

        fireEvent.change(input, { target: { files: [new File(['ir'], 'vault.wav', { type: 'audio/wav' })] } });
        const fileName = await screen.findByText('vault.wav');
        fireEvent.click(viewTab('Reverb'));
        expect(fileName).not.toBeVisible();
        fireEvent.click(viewTab('Signal flow'));

        expect(fileName).toBeVisible();
    });

    it('writes a whole Decay EQ point drag under one undo step', () => {
        render(<ProofChamberPanel deviceId="test-device" />);
        const point = screen.getByRole('slider', { name: 'Decay EQ Mid' }).closest('div');
        if (!point) {
            throw new TypeError('The Decay EQ point is missing');
        }
        Object.defineProperty(point, 'setPointerCapture', { value: vi.fn() });
        const write = (value: number) => ({
            type: 'setDeviceParameter',
            payload: { deviceId: 'test-device', paramId: 'decay_eq_2', value },
        });

        fireEvent.pointerDown(point, { pointerId: 1, button: 0, clientY: 100 });
        fireEvent.pointerMove(point, { pointerId: 1, clientY: 45 });
        fireEvent.pointerMove(point, { pointerId: 1, clientY: 155 });
        fireEvent.pointerUp(point, { pointerId: 1 });
        fireEvent.pointerMove(point, { pointerId: 1, clientY: 45 });

        expect(generateGroupId).toHaveBeenCalledExactlyOnceWith('Set Decay EQ Mid');
        expect(vi.mocked(executeUserAppAction).mock.calls).toEqual([
            [write(2), 'group-test'],
            [write(0.5), 'group-test'],
        ]);
    });

    /**
     * The refusal wording, pinned against the three sibling-outcome messages
     * that also satisfy a bare once/space-name/'warning' probe: the ambiguous
     * hedge, the degraded-history warning, and the failed toast.
     */
    function expectRefusalWording(message: string | undefined): void {
        expect(message).toContain('plate');
        expect(message).toContain("can't be changed right now");
        expect(message).not.toContain('reload the project');
        expect(message).not.toContain('undo history');
        expect(message).not.toContain('see logs for details');
    }

    /**
     * Stand-in for the engine store behind `updateChamberEngine`: the seed is
     * the pre-click engine state, and every write applies the updater the way
     * the real store does, so the state the click leaves behind can be read
     * back out. A bare `vi.fn()` never invokes the panel's updater, so the
     * previous state could neither be captured nor observed.
     */
    function seedChamberEngine(initialEngineState: ProofChamberEngineState): {
        current: () => ProofChamberEngineState;
    } {
        let engineState = initialEngineState;
        vi.mocked(updateChamberEngine).mockImplementation((_deviceId, updater) => {
            engineState = updater({ ...engineState });
        });
        return { current: () => engineState };
    }

    /**
     * Seed the project truth the panel's hydrate effect and rollback read:
     * `parameterValues` in the stored form the device persists — numbers for
     * the numeric fields, 0/1 for the switches, the `ALGORITHM_MAP` wire value
     * for the algorithm — on a track the panel finds by device id.
     */
    function seedProjectTruth(engineState: ProofChamberEngineState): void {
        const parameterValues: Record<string, number> = {
            algorithm: ALGORITHM_MAP[engineState.algorithm],
        };
        for (const [field, paramId] of Object.entries(PARAM_MAP)) {
            const value = engineState[field as keyof ProofChamberEngineState];
            if (typeof value === 'number') {
                parameterValues[paramId] = value;
            } else if (typeof value === 'boolean') {
                parameterValues[paramId] = value ? 1 : 0;
            }
        }
        vi.mocked(useStore).mockImplementation((_store, defaultValue) => {
            if (typeof defaultValue === 'object' && defaultValue !== null && 'tracks' in defaultValue) {
                return {
                    ...defaultValue,
                    tracks: [{ devices: [{ id: 'test-device', parameterValues }] }],
                };
            }
            return fullDeckFixture(defaultValue);
        });
    }

    /**
     * Loading a space is the panel's one `executeAppActionBatch` gesture, and
     * the batch resolves rather than rejecting when the project refuses the
     * write, so a call site that drops the result makes the click silently do
     * nothing on a repair-required or brief-locked project. The refusal must
     * reach the user as exactly one warning carrying the refusal wording: the
     * hedged and degraded-history messages satisfy a loose
     * once/space-name/'warning' probe just as well, so the wording is asserted
     * against those outcomes rather than left to whichever branch answers.
     */
    it('warns once with the refusal wording and restores the engine when the space-load batch is conflicted', async () => {
        const preClickEngineState = { ...DEFAULT_PARAMS, mix: 0.37 };
        const engine = seedChamberEngine(preClickEngineState);
        vi.mocked(executeAppActionBatch).mockResolvedValueOnce({
            status: 'conflicted',
            reason: 'Project repair is required before project actions can execute',
            actions: [],
        });
        render(<ProofChamberPanel deviceId="test-device" />);

        choosePreset('Plate');

        await waitFor(() => {
            expect(notifyUser).toHaveBeenCalledTimes(1);
        });
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining("can't be changed right now"), 'warning');
        const [conflictedMessage] = vi.mocked(notifyUser).mock.calls[0] ?? [];
        expectRefusalWording(conflictedMessage);
        expect(notifyUser).not.toHaveBeenCalledWith(expect.anything(), 'error');
        // Two engine writes — the optimistic preset, then the pre-click state
        // back over it. One write would mean the restore never ran; the seeded
        // state (mix 0.37) differs from the plate preset in seven fields, so
        // the read-back only matches when the preset did not survive (issue
        // #3860).
        expect(vi.mocked(updateChamberEngine).mock.calls).toHaveLength(2);
        expect(engine.current()).toEqual(preClickEngineState);
    });

    /**
     * `rejected` and `conflicted` are the two refusal statuses and route to the
     * same branch, so a wording regression there must fail on both fixtures —
     * exercising only `conflicted` would leave `rejected` an untested promise
     * that the shared branch keeps them worded alike.
     */
    it('warns once with the same refusal wording and restores the engine when the space-load batch is rejected', async () => {
        const preClickEngineState = { ...DEFAULT_PARAMS, mix: 0.37 };
        const engine = seedChamberEngine(preClickEngineState);
        vi.mocked(executeAppActionBatch).mockResolvedValueOnce({
            status: 'rejected',
            reason: 'Project repair is required before project actions can execute',
            actions: [],
        });
        render(<ProofChamberPanel deviceId="test-device" />);

        choosePreset('Plate');

        await waitFor(() => {
            expect(notifyUser).toHaveBeenCalledTimes(1);
        });
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining("can't be changed right now"), 'warning');
        const [rejectedMessage] = vi.mocked(notifyUser).mock.calls[0] ?? [];
        expectRefusalWording(rejectedMessage);
        expect(notifyUser).not.toHaveBeenCalledWith(expect.anything(), 'error');
        // The same engine restore the conflicted fixture pins: the refusal
        // branch is shared, so the restore must hold on both of its statuses.
        expect(vi.mocked(updateChamberEngine).mock.calls).toHaveLength(2);
        expect(engine.current()).toEqual(preClickEngineState);
    });

    it('stays silent and keeps the preset engine state when the space-load batch commits', async () => {
        const engine = seedChamberEngine({ ...DEFAULT_PARAMS, mix: 0.37 });
        render(<ProofChamberPanel deviceId="test-device" />);

        choosePreset('Plate');

        // Wait for the awaited dispatch to settle before asserting the silence,
        // so a late notification cannot slip past the assertion.
        await waitFor(() => {
            expect(executeAppActionBatch).toHaveBeenCalledTimes(1);
        });
        expect(notifyUser).not.toHaveBeenCalled();
        // The committed load stands: the optimistic preset is what the engine
        // keeps, and the single write is that preset and nothing else.
        expect(vi.mocked(updateChamberEngine).mock.calls).toHaveLength(1);
        expect(engine.current()).toEqual(expandSpacePreset('plate'));
    });

    /**
     * A `committed-with-warning` batch did land the space, but post-commit
     * history work failed — the grouped one-history-step undo entry this
     * gesture promises is missing or partial, and the next undo may step past
     * the whole load. Silence would keep the promise the history no longer
     * holds, so the load must surface as exactly one warning naming the space
     * and the undo consequence.
     */
    it('warns once about degraded undo history when the space-load batch commits with a warning', async () => {
        vi.mocked(executeAppActionBatch).mockResolvedValueOnce({
            status: 'committed-with-warning',
            warning: 'history observer unavailable',
            actions: [],
        });
        render(<ProofChamberPanel deviceId="test-device" />);

        choosePreset('Plate');

        await waitFor(() => {
            expect(notifyUser).toHaveBeenCalledTimes(1);
        });
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('undo'), 'warning');
        const [committedWarningMessage] = vi.mocked(notifyUser).mock.calls[0] ?? [];
        expect(committedWarningMessage).toContain('plate');
        expect(committedWarningMessage).not.toContain("can't be changed");
        expect(notifyUser).not.toHaveBeenCalledWith(expect.anything(), 'error');
    });

    /**
     * An ambiguous batch may have persisted the space and may not have — the
     * storage transaction's commit state is unknown — so the warning hedges
     * rather than claiming the refusal the batch never issued. The hedge points
     * at a project reload, the one truth-derived view that distinguishes the
     * outcomes: the tray re-hydrates from project truth on this path, but which
     * truth that is depends on the unknown commit, so only the reload confirms
     * what the engine is running. A silent branch would leave the click's
     * outcome unknowable; a refusal toast would name a false cause.
     */
    it('hedges with one warning pointing at a project reload when the space-load batch is ambiguous', async () => {
        seedChamberEngine({ ...DEFAULT_PARAMS, mix: 0.37 });
        vi.mocked(executeAppActionBatch).mockResolvedValueOnce({
            status: 'ambiguous',
            reason: 'unknown commit state',
            actions: [],
        });
        render(<ProofChamberPanel deviceId="test-device" />);

        // The mount effect hydrates once; drop that call so the assertion below
        // can only be satisfied by the ambiguous branch's own re-hydrate, never
        // by the one the panel makes on mount.
        vi.mocked(hydrateChamberStateFromProject).mockClear();

        choosePreset('Plate');

        await waitFor(() => {
            expect(notifyUser).toHaveBeenCalledTimes(1);
        });
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('reload the project'), 'warning');
        const [ambiguousMessage] = vi.mocked(notifyUser).mock.calls[0] ?? [];
        expect(ambiguousMessage).toContain('plate');
        expect(ambiguousMessage).toContain('may not have persisted');
        expect(ambiguousMessage).not.toContain("can't be changed");
        expect(ambiguousMessage).not.toContain('Space tray');
        expect(notifyUser).not.toHaveBeenCalledWith(expect.anything(), 'error');
        // The commit state is unknown, so the pre-click snapshot must not be
        // restored over a write that may have landed: the only engine write is
        // the optimistic one, and the resync goes through the project hydrate.
        expect(vi.mocked(updateChamberEngine).mock.calls).toHaveLength(1);
        expect(hydrateChamberStateFromProject).toHaveBeenCalledWith('test-device');
    });

    /**
     * A `failed` batch is a handler or storage throw, not a project refusal:
     * the toast must stay cause-neutral and point at the logs, never at the
     * "project can't be changed" refusal text, which would launder the real
     * failure into a false cause.
     */
    it('errors once with a cause-neutral message and restores the engine when the space-load batch fails', async () => {
        const preClickEngineState = { ...DEFAULT_PARAMS, mix: 0.37 };
        const engine = seedChamberEngine(preClickEngineState);
        vi.mocked(executeAppActionBatch).mockResolvedValueOnce({
            status: 'failed',
            reason: 'handler threw',
            actions: [],
        });
        render(<ProofChamberPanel deviceId="test-device" />);

        choosePreset('Plate');

        await waitFor(() => {
            expect(notifyUser).toHaveBeenCalledTimes(1);
        });
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('see logs for details'), 'error');
        const [failedMessage] = vi.mocked(notifyUser).mock.calls[0] ?? [];
        expect(failedMessage).toContain('plate');
        expect(failedMessage).not.toContain("can't be changed");
        expect(notifyUser).not.toHaveBeenCalledWith(expect.anything(), 'warning');
        // A failed batch is not an applied one: the optimistic preset went out
        // first and the pre-click state came back over it, exactly as on the
        // refusal statuses (issue #3860).
        expect(vi.mocked(updateChamberEngine).mock.calls).toHaveLength(2);
        expect(engine.current()).toEqual(preClickEngineState);
    });

    /**
     * Two optimistic clicks whose batches both refuse: by the time the second
     * click captures its snapshot, the live engine store holds the FIRST
     * click's optimistic preset, so a snapshot read back from the store would
     * restore that preset as "the pre-click state" and re-create the very
     * defect the rollback prevents. The snapshot must come from project truth,
     * which an optimistic write never moves.
     */
    it('restores project truth, not the earlier optimistic preset, when overlapping space loads both refuse', async () => {
        const preClickEngineState = { ...DEFAULT_PARAMS, mix: 0.37 };
        const engine = seedChamberEngine(preClickEngineState);
        seedProjectTruth(preClickEngineState);
        vi.mocked(executeAppActionBatch).mockResolvedValueOnce({
            status: 'conflicted',
            reason: 'Project repair is required before project actions can execute',
            actions: [],
        });
        vi.mocked(executeAppActionBatch).mockResolvedValueOnce({
            status: 'conflicted',
            reason: 'Project repair is required before project actions can execute',
            actions: [],
        });
        render(<ProofChamberPanel deviceId="test-device" />);

        // The list stays open over a choice, so both loads come from the one opening.
        const list = openPresets();
        fireEvent.click(within(list).getByRole('button', { name: 'Plate' }));
        fireEvent.click(within(list).getByRole('button', { name: 'Cathedral' }));

        // Two optimistic writes, then two rollbacks once both refusals settle.
        await waitFor(() => {
            expect(vi.mocked(updateChamberEngine).mock.calls).toHaveLength(4);
        });
        // Project truth holds every persisted field, and both presets retune
        // all six of these — plate to (0.5, 0.6, 0.15, 0.85, 0.5, 0) and
        // cathedral to (1.0, 0.85, 0.2, 0.9, 0.4, 40) — so the engine ending
        // on the seeded truth's values means neither preset survived. The
        // session-only `space` is the one field truth does not hold and the
        // one field an unresolved earlier click can still own, so it is
        // deliberately not pinned here.
        expect(engine.current()).toEqual(
            expect.objectContaining({
                size: preClickEngineState.size,
                decay: preClickEngineState.decay,
                damping: preClickEngineState.damping,
                diffusion: preClickEngineState.diffusion,
                modDepth: preClickEngineState.modDepth,
                predelay: preClickEngineState.predelay,
            })
        );
    });

    /**
     * The algorithm chips are the only surface that writes `algorithm`, and the
     * number they write is persisted and replayed verbatim on load. Reverse
     * carries 6 rather than 4, because 4 and 5 are reserved for the two
     * convolution-backed engines that have no impulse response to render.
     */
    function dispatchedAlgorithmValues(): number[] {
        return vi
            .mocked(executeUserAppAction)
            .mock.calls.map(([action]) => action)
            .filter((action) => action.type === 'setDeviceParameter' && action.payload.paramId === 'algorithm')
            .map((action) => (action.type === 'setDeviceParameter' ? action.payload.value : -1));
    }

    it('dispatches the reverse algorithm at the wire value the engine dispatch expects', () => {
        render(<ProofChamberPanel deviceId="test-device" />);

        fireEvent.click(algorithmChip('Reverse'));

        expect(dispatchedAlgorithmValues()).toEqual([6]);
    });

    it('offers no chip that would select an engine with no impulse response', () => {
        render(<ProofChamberPanel deviceId="test-device" />);

        for (const label of ['Plate', 'FDN 8', 'FDN 16', 'Spring', 'Reverse']) {
            fireEvent.click(algorithmChip(label));
        }

        expect(dispatchedAlgorithmValues()).toEqual([0, 1, 2, 3, 6]);
    });

    it('shows the current algorithm exactly once in the selector', () => {
        render(<ProofChamberPanel deviceId="test-device" />);

        const choices = within(screen.getByRole('group', { name: 'Reverb algorithm' }));
        expect(choices.getAllByRole('button')).toHaveLength(5);
        expect(choices.getByRole('button', { pressed: true })).toHaveAccessibleName('Plate');
    });

    it.each(['Reverb algorithm', 'Factory presets'])('draws the %s choices with no lamp, still announced', (group) => {
        render(<ProofChamberPanel deviceId="test-device" />);
        openPresets();

        const chips = within(screen.getByRole('group', { name: group })).getAllByRole('button');
        for (const chip of chips) {
            expect(chip).not.toHaveClass('daw-lamp');
            expect(chip).toHaveAttribute('aria-pressed');
        }
    });

    it.each(['Freeze', 'Saturation', 'Shimmer'])('keeps the lamp on the Dutch Oven %s key', (name) => {
        render(<ProofChamberPanel deviceId="test-device" />);

        const key = screen.getByRole('button', { name });
        expect(key).toHaveClass('daw-lamp');
        expect(key).toHaveAttribute('aria-pressed');
    });

    it('dispatches a Decay EQ band change from its slider with the contract `value` field', () => {
        render(<ProofChamberPanel deviceId="test-device" />);

        const band = screen.getByRole('slider', { name: 'Decay EQ Mid' });
        expect(band).toBeEnabled();
        fireEvent.change(band, { target: { value: '1.75' } });

        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'setDeviceParameter',
            payload: { deviceId: 'test-device', paramId: 'decay_eq_2', value: 1.75 },
        });
    });

    /**
     * The plate implements three saturation curves and always ran the first
     * one, because no surface could write `saturation_type`. The curve keys
     * are the surface, and they hang off the Saturation switch that gates the
     * branch running them — taking a curve while saturation is off would
     * advertise a choice with no effect.
     */
    it('keeps the saturation curve keys dimmed and unwritable while saturation is off', () => {
        render(<ProofChamberPanel deviceId="test-device" />);

        expect(screen.getByRole('button', { name: 'Saturation', pressed: false })).toBeVisible();
        const curves = within(screen.getByRole('group', { name: 'Saturation curve' })).getAllByRole('button');
        expect(curves).toHaveLength(3);
        for (const curve of curves) {
            expect(curve).toHaveAttribute('aria-disabled', 'true');
            expect(curve).toHaveAccessibleDescription('Turn Saturation on first');
            fireEvent.click(curve);
        }
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('keeps the shimmer amount and pitch dimmed and unwritable while shimmer is off', () => {
        render(<ProofChamberPanel deviceId="test-device" />);

        const amount = screen.getByRole('slider', { name: 'Amount' });
        expect(amount).toHaveAttribute('aria-disabled', 'true');
        expect(amount).toHaveAccessibleDescription('Turn Shimmer on first');
        fireEvent.keyDown(amount, { key: 'ArrowUp' });
        const pitches = within(screen.getByRole('group', { name: 'Shimmer pitch' })).getAllByRole('button');
        expect(pitches).toHaveLength(2);
        for (const pitch of pitches) {
            expect(pitch).toHaveAttribute('aria-disabled', 'true');
            expect(pitch).toHaveAccessibleDescription('Turn Shimmer on first');
            fireEvent.click(pitch);
        }
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('gives the algorithm reason for shimmer controls an algorithm ignores, whatever the switch says', () => {
        showEngineState({ algorithm: 'reverse' });
        render(<ProofChamberPanel deviceId="test-device" />);

        expect(screen.getByRole('slider', { name: 'Amount' })).toHaveAccessibleDescription(/Reverse/);
        expect(screen.getByRole('button', { name: 'Octave' })).toHaveAccessibleDescription(/Reverse/);
    });

    it.each([
        ['Pre-delay', 'steel'],
        ['Decay', 'orange'],
        ['Mod rate', 'red'],
        ['Mix', 'lavender'],
    ])('rings the %s knob in its group’s %s part colour', (name, part) => {
        render(<ProofChamberPanel deviceId="test-device" />);

        const knob = screen.getByRole('slider', { name });
        const ring = knob.querySelector<HTMLElement>('[style*="conic-gradient"]');

        expect(ring?.style.background).toContain('var(--part-color,');
        expect(knob.closest('section')).toHaveClass(`[--part-color:var(--color-part-${part})]`);
    });

    it('draws the ring of a dimmed knob with no coloured arc', () => {
        render(<ProofChamberPanel deviceId="test-device" />);

        const knob = screen.getByRole('slider', { name: 'Amount' });
        const ring = knob.querySelector<HTMLElement>('[style*="conic-gradient"]');

        expect(ring?.style.background).toContain('var(--color-knob-track)');
        expect(ring?.style.background).not.toContain('--part-color');
    });

    it('draws unavailable keys quiet through the shared button and marks the set choice', () => {
        showEngineState({ algorithm: 'reverse' });
        render(<ProofChamberPanel deviceId="test-device" />);

        const freeze = screen.getByRole('button', { name: 'Freeze' });
        expect(freeze).toHaveAttribute('aria-disabled', 'true');
        expect(freeze).toHaveClass('daw-quiet-focusable');

        const curves = within(screen.getByRole('group', { name: 'Saturation curve' }));
        expect(curves.getByRole('button', { name: 'Tanh' })).toHaveAttribute('data-unavailable', 'true');
        expect(curves.getByRole('button', { name: 'Tanh' })).toHaveClass('daw-quiet-chosen');
        expect(curves.getByRole('button', { name: 'Clip' })).toHaveAttribute('data-unavailable', 'true');
        expect(curves.getByRole('button', { name: 'Clip' })).not.toHaveClass('daw-quiet-chosen');
    });

    it.each([
        ['Vintage mode', {}, '80s', { paramId: 'vintage', value: 1 }],
        ['Shimmer pitch', { shimmer: true }, 'Fifth', { paramId: 'shimmer_pitch', value: 0 }],
    ])('writes the chosen %s key', (group, engineState, label, write) => {
        showEngineState(engineState);
        render(<ProofChamberPanel deviceId="test-device" />);

        fireEvent.click(within(screen.getByRole('group', { name: group })).getByRole('button', { name: label }));

        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'setDeviceParameter',
            payload: { deviceId: 'test-device', ...write },
        });
    });

    it.each([
        ['Pre-delay', { predelay: 40 }, '40 ms'],
        ['Decay', { decay: 0.85 }, '0.850'],
        ['Gravity', { gravity: 0.5 }, '+0.50'],
        ['Gravity', { gravity: -0.5 }, '−0.50'],
        ['Width', { width: 1.4 }, '70%'],
        ['Mod rate', { modRate: 1 }, '1.0 Hz'],
        ['Low cut', { lowCut: 120 }, '120 Hz'],
        ['High cut', { highCut: 8000 }, '8.0 kHz'],
    ])('prints and says the %s value of %o as %s', (name, engineState, text) => {
        showEngineState(engineState);
        render(<ProofChamberPanel deviceId="test-device" />);

        expect(screen.getByRole('slider', { name })).toHaveAttribute('aria-valuetext', text);
        expect(screen.getByText(text)).toBeInTheDocument();
    });

    it('prints a decay in seconds for an algorithm that reads it as a tail length', () => {
        showEngineState({ algorithm: 'fdn-8', decay: 0.999 });
        render(<ProofChamberPanel deviceId="test-device" />);

        expect(screen.getByRole('slider', { name: 'Decay' })).toHaveAttribute('aria-valuetext', '29.8 s');
    });

    it('dispatches the saturation curve at the index the engine matches on', () => {
        const chamberState = {
            activeInstanceId: 'test-device',
            instances: {
                'test-device': {
                    id: 'test-device',
                    isBypassed: false,
                    engineState: { ...DEFAULT_PARAMS, saturation: true },
                },
            },
        };
        vi.mocked(useStore).mockImplementation((_store, defaultValue) => {
            if (typeof defaultValue === 'object' && defaultValue !== null && 'instances' in defaultValue) {
                return chamberState;
            }
            return fullDeckFixture(defaultValue);
        });

        render(<ProofChamberPanel deviceId="test-device" />);

        fireEvent.click(screen.getByRole('button', { name: 'Cheby' }));

        // 1 is the Chebyshev arm of `soft_saturate`, reached through
        // `(value as u8).min(2)`. A chip that sent an ordinal from its own
        // position in some other list would land on a different curve.
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'setDeviceParameter',
            payload: { deviceId: 'test-device', paramId: 'saturation_type', value: 1 },
        });
    });

    it('offers a keyboard-focusable Dutch Oven controls scroll region', () => {
        render(<ProofChamberPanel deviceId={'test-device'} />);
        expect(screen.getByRole('region', { name: 'Dutch Oven controls' })).toHaveAttribute('tabindex', '0');
    });

    it.each([
        ['plate', 6],
        ['fdn-8', 6],
        ['fdn-16', 6],
        ['spring', 6],
        ['reverse', 0],
    ] as const)('shows the Tail view under %s with %i Decay EQ sliders', (algorithm, count) => {
        showEngineState({ algorithm });
        render(<ProofChamberPanel deviceId="test-device" />);
        const tail = screen.getByRole('region', { name: 'Tail view' });

        expect(within(tail).queryAllByRole('slider', { name: /^Decay EQ / })).toHaveLength(count);
    });

    it('reads the decay times and the Decay knob from the measurement', () => {
        const times = (seconds: number) => ({ 10: 0.1, 20: 0.2, 30: 0.3, 40: 0.4, 50: 0.5, 60: seconds });
        vi.mocked(useDutchOvenDecay).mockReturnValue({
            kind: 'decays',
            bands: [
                { frequencyHz: 100, secondsToDrop: times(2.5) },
                { frequencyHz: 1000, secondsToDrop: times(1.8) },
                { frequencyHz: 8000, secondsToDrop: null },
            ],
        });
        render(<ProofChamberPanel deviceId="test-device" />);

        expect(screen.getByText('100 Hz')).toHaveTextContent('2.5 s');
        expect(screen.getByText('1 kHz')).toHaveTextContent('1.8 s');
        expect(screen.getByText('8 kHz')).toHaveTextContent('Holds');
        expect(screen.getByRole('slider', { name: 'Decay' })).toHaveAttribute('aria-valuetext', '1.8 s');
        expect(within(screen.getByRole('region', { name: 'Tail view' })).getByRole('status')).toHaveTextContent(
            'Over 60 seconds'
        );
    });

    it('says when the decay could not be measured, and keeps the knob on its own reading', () => {
        vi.mocked(useDutchOvenDecay).mockReturnValue({ kind: 'failed' });
        render(<ProofChamberPanel deviceId="test-device" />);
        const tail = screen.getByRole('region', { name: 'Tail view' });

        expect(within(tail).getByRole('status')).toHaveTextContent('The decay could not be measured');
        expect(screen.queryByText('1 kHz')).not.toBeInTheDocument();
        expect(screen.getByRole('slider', { name: 'Decay' })).toHaveAttribute('aria-valuetext', '0.500');
    });

    it('shows the Reverse window length and says why it has no Decay EQ', () => {
        showEngineState({ algorithm: 'reverse', size: 0.6 });
        render(<ProofChamberPanel deviceId="test-device" />);
        const tail = screen.getByRole('region', { name: 'Tail view' });

        const stand = within(tail).getByRole('button', { name: 'Decay EQ' });
        expect(stand).toHaveAttribute('aria-disabled', 'true');
        expect(stand).toHaveAccessibleDescription(/Reverse/);
        expect(within(tail).getByRole('status')).toHaveTextContent('Played backwards, seconds');
        expect(screen.getByText('Length')).toHaveTextContent('2.0 s');
    });

    it('shows a held block for Freeze, with no Decay EQ sliders', () => {
        showEngineState({ freeze: true });
        render(<ProofChamberPanel deviceId="test-device" />);
        const tail = screen.getByRole('region', { name: 'Tail view' });

        expect(within(tail).getByRole('status')).toHaveTextContent('Frozen: the tail holds');
        expect(within(tail).queryByRole('slider')).not.toBeInTheDocument();
        expect(within(tail).getByRole('button', { name: 'Decay EQ' })).toHaveAccessibleDescription(/Freeze/);
    });

    it('draws the First reflections picture with twelve reflections on Plate and without them on Reverse', () => {
        const { rerender } = render(<ProofChamberPanel deviceId="test-device" />);

        expect(
            screen.getByRole('img', { name: 'Dry sound, twelve reflections and the start of the tail, in time' })
        ).toBeInTheDocument();

        showEngineState({ algorithm: 'reverse' });
        rerender(<ProofChamberPanel deviceId="test-device" />);

        expect(screen.getByRole('img', { name: 'Dry sound and the start of the tail, in time' })).toBeInTheDocument();
    });

    it('dispatches parameter actions from the Signal flow Start, Diffusers, and Feedback knobs', () => {
        render(<ProofChamberPanel deviceId="test-device" />);
        fireEvent.click(viewTab('Signal flow'));
        const signalFlow = screen.getByRole('tabpanel', { name: 'Signal flow' });

        const predelay = within(within(signalFlow).getByRole('region', { name: 'Start' })).getByRole('slider', {
            name: 'Pre-delay',
        });
        const diffusion = within(within(signalFlow).getByRole('region', { name: 'Diffusers' })).getByRole('slider', {
            name: 'Diffusion',
        });
        const decay = within(within(signalFlow).getByRole('region', { name: 'Feedback' })).getByRole('slider', {
            name: 'Decay',
        });

        fireEvent.keyDown(predelay, { key: 'End' });
        fireEvent.keyDown(diffusion, { key: 'Home' });
        fireEvent.keyDown(decay, { key: 'End' });

        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'setDeviceParameter',
            payload: { deviceId: 'test-device', paramId: 'predelay', value: 500 },
        });
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'setDeviceParameter',
            payload: { deviceId: 'test-device', paramId: 'diffusion', value: 0 },
        });
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'setDeviceParameter',
            payload: { deviceId: 'test-device', paramId: 'decay', value: 0.999 },
        });
    });

    it('updates the Signal flow top-right readout between Each pass and Played backwards', () => {
        const { rerender } = render(<ProofChamberPanel deviceId="test-device" />);
        fireEvent.click(viewTab('Signal flow'));

        expect(screen.getByText('Each pass')).toBeVisible();
        expect(screen.getByText('363 ms')).toBeVisible();

        showEngineState({ algorithm: 'reverse', size: 1, decay: 0.85 });
        rerender(<ProofChamberPanel deviceId="test-device" />);

        expect(screen.getByText('Played backwards')).toBeVisible();
        expect(screen.getByText('3.0 s')).toBeVisible();
        expect(screen.getByText('−1.4 dB')).toBeVisible();
    });
});
