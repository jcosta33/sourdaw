import { render as renderComponent, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { createTrack } from '#/modules/Arrangement/useCases';
import { readThemeToken } from '#/styles/testing/themeTokens';
import { dbToGain, FADER_MAX_GAIN } from '#/utils/audioLevelLaw';

import { stripNameColor, stripNameSize } from '../../../../__tests__/stripNamePaint';
import { MasterChannelStrip } from '../MasterChannelStrip';

import type { AppAction } from '#/utils/handlerContract';

function render(ui: React.ReactElement) {
    return renderComponent(<TooltipProvider>{ui}</TooltipProvider>);
}

it('explains the master output and track gain from the stereo output heading', async () => {
    render(<MasterChannelStrip />);

    const help = screen.getByRole('button', { name: 'About Master output gain' });
    fireEvent.focus(help);

    expect(await screen.findByRole('tooltip')).toHaveTextContent(
        'The Mixer Master fader sets the stereo output level for playback and mixdown. To adjust the level of the Master track before it reaches this fader, select the Master track and change Volume in the Inspector.'
    );
});

/**
 * The action entry the fake stacks push when a write "records": shaped like
 * `ActionUndoEntry` where it matters, since production reads it through the
 * union's `kind` discriminant and compares its `action` against the dispatched
 * object by reference — which is how `createUndoEntry` stores it.
 */
type RecordedActionEntry = { kind: 'action'; action: AppAction };

const makeRecordedEntry = (action: AppAction): RecordedActionEntry => ({
    kind: 'action',
    action,
});

// Mock hooks
const storeMocks = vi.hoisted(() => ({
    useStore: vi.fn<() => { masterGain: number }>(() => ({
        masterGain: 80,
    })),
    // What `restoreEngineFromProjectTruth` reads directly off `transportStore.value`
    // — deliberately a separate knob from `useStore`'s mock return above, so a
    // test can diverge them: the hook drives what the strip *displays*, this
    // drives what project truth *is* by the time a settled dispatch resolves.
    transportStoreValue: { masterGain: 80 } as { masterGain: number } | undefined,
}));

vi.mock('#/infra/store/useStore', () => ({
    useStore: storeMocks.useStore,
}));

vi.mock('#/modules/Transport/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/stores')>()),
    transportStore: {
        get value() {
            return storeMocks.transportStoreValue;
        },
    },
}));

// Mock useCases
vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    setMasterGain: vi.fn<(gain: number) => void>(),
}));

const commandMocks = vi.hoisted(() => ({
    executeUserAppAction: vi.fn((_action: AppAction) => Promise.resolve()),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: commandMocks.executeUserAppAction,
}));

const promptMocks = vi.hoisted(() => ({
    promptUser: vi.fn<() => Promise<string | null>>(() => Promise.resolve(null)),
    projectEpoch: 0,
}));

vi.mock('#/utils/Notification/promptUser', () => ({ promptUser: promptMocks.promptUser }));

vi.mock('#/modules/Project/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Project/useCases')>()),
    captureProjectTransitionAuthority: () => {
        const epoch = promptMocks.projectEpoch;
        return { isCurrent: () => promptMocks.projectEpoch === epoch };
    },
}));

const undoStoreMocks = vi.hoisted(() => ({
    // The undo stack top the strip's record gate reads. A stable sentinel is
    // what makes "nothing recorded" observable: the gate arms only when the top
    // is the action entry THIS dispatch recorded — the same object the dispatch
    // mock received — so the sentinel must hold its identity while the stack
    // stands still, and a recording write must replace it with an action entry
    // whose `action` is that object.
    stackTop: undefined as { readonly marker: string } | RecordedActionEntry | undefined,
}));

vi.mock('#/modules/Command/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/stores')>()),
    undoHistoryStore: {
        get value() {
            return {
                past: undoStoreMocks.stackTop === undefined ? [] : [undoStoreMocks.stackTop],
                future: [],
            };
        },
    },
}));

// Mock child components
// `data-transient` lets a test drive the mock as either a mid-drag sample or a
// settled commit: `Fader`'s real contract is a second `onChange` argument, which
// a bare `<input onChange>` has no room to carry, so the test sets the attribute
// on the node before firing `change` and the mock reads it back off.
vi.mock('#/components/daw/Fader', () => ({
    Fader: ({
        value,
        onChange,
        step = 0.5,
        max,
        'aria-label': ariaLabel,
    }: {
        value: number;
        onChange: (val: number, isTransient?: boolean) => void;
        step?: number;
        max?: number;
        'aria-label'?: string;
    }) => (
        <input
            type="range"
            data-testid="fader"
            data-max={max}
            aria-label={ariaLabel}
            value={value}
            onChange={(event) => {
                const isTransient = event.target.dataset.transient === 'true';
                onChange(parseFloat(event.target.value), isTransient);
            }}
            onKeyDown={(event) => {
                if (event.key === 'ArrowUp') {
                    onChange(value + step, false);
                }
            }}
        />
    ),
}));

vi.mock('../MixerLevelReadout', () => ({
    MixerLevelReadout: ({ control, value }: { control: React.ReactNode; value: React.ReactNode }) => (
        <div data-testid="mixer-level-readout">
            {control}
            <span data-testid="level-value">{value}</span>
        </div>
    ),
}));

describe('MasterChannelStrip', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        // `mockReturnValue` (used below to prove a cleared `gestureGain` reads a
        // later store change) overrides the base implementation permanently —
        // `clearAllMocks` resets calls, not implementations — so every test
        // re-asserts the 80 default rather than inheriting whatever a prior
        // test last set it to.
        storeMocks.useStore.mockReturnValue({ masterGain: 80 });
        storeMocks.transportStoreValue = { masterGain: 80 };
        commandMocks.executeUserAppAction.mockResolvedValue(undefined);
        promptMocks.promptUser.mockResolvedValue(null);
        promptMocks.projectEpoch = 0;
        undoStoreMocks.stackTop = undefined;
    });

    it('should render with correct width class', () => {
        render(<MasterChannelStrip />);
        expect(screen.getByRole('row', { name: 'Master channel' })).toHaveClass('w-24');
    });

    it('takes the strip and selected-ground rules the stylesheet draws focus and selection with', () => {
        const { unmount } = render(<MasterChannelStrip />);
        const strip = screen.getByRole('row', { name: 'Master channel' });
        expect(strip.matches('.mixer-strip')).toBe(true);
        expect(strip.matches('.mixer-strip-ground[data-selected]')).toBe(false);
        unmount();

        render(<MasterChannelStrip isSelected />);

        expect(screen.getByRole('row', { name: 'Master channel' }).matches('.mixer-strip-ground[data-selected]')).toBe(
            true
        );
    });

    it('should show "Master" label', () => {
        render(<MasterChannelStrip />);
        expect(screen.getByText('Master')).toBeInTheDocument();
    });

    it.each([
        { state: 'resting', isSelected: false, dark: '--color-text-secondary' },
        { state: 'selected', isSelected: true, dark: '--color-text-primary' },
    ])('draws the name of a $state strip small, in its tone', ({ isSelected, dark }) => {
        render(<MasterChannelStrip isSelected={isSelected} />);
        const name = screen.getByText('Master');

        expect(stripNameColor('dark', name)).toBe(readThemeToken('dark', dark));
        expect(stripNameColor('light', name)).toBe(readThemeToken('light', '--color-text-primary'));
        expect(stripNameSize(name)).toEqual(['text-[10px]', 'leading-3']);
    });

    it('opens the master gain context menu and commits Reset to Default through the typed action', async () => {
        storeMocks.useStore.mockReturnValue({ masterGain: 60 });
        storeMocks.transportStoreValue = { masterGain: 60 };
        render(<MasterChannelStrip />);

        fireEvent.contextMenu(screen.getByRole('slider', { name: 'Master gain' }), {
            clientX: 120,
            clientY: 140,
        });

        expect(screen.getByRole('menu', { name: 'Master gain actions' })).toBeInTheDocument();
        fireEvent.click(screen.getByRole('menuitem', { name: 'Reset to Default' }));
        await waitFor(() => expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(1));
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith(
            {
                type: 'setMasterGain',
                payload: { gain: 0.8, expectedPercent: 60 },
            },
            { onCommitted: expect.any(Function) }
        );
    });

    it('keeps the strip menu closed on a right-click inside the fader menu', () => {
        // A right-click opens the strip menu only once the project has a master row.
        const track = createTrack({ id: 'master', name: 'Master', kind: 'master' });
        render(<MasterChannelStrip track={track} />);
        fireEvent.contextMenu(screen.getByRole('slider', { name: 'Master gain' }));

        fireEvent.contextMenu(screen.getByRole('menuitem', { name: 'Reset to Default' }));

        expect(screen.getByRole('menu', { name: 'Master gain actions' })).toBeInTheDocument();
        expect(screen.queryByRole('menu', { name: 'Master channel actions' })).not.toBeInTheDocument();
    });

    it('offers Enter Value from the master gain context menu', () => {
        render(<MasterChannelStrip />);

        fireEvent.contextMenu(screen.getByRole('slider', { name: 'Master gain' }));

        expect(screen.getByRole('menuitem', { name: 'Enter Value' })).toBeInTheDocument();
    });

    it.each([
        { input: '0 dB', gain: 1 },
        { input: '-6 dB', gain: dbToGain(-6) },
    ])('commits $input through the same settled typed action as the fader', async ({ input, gain }) => {
        promptMocks.promptUser.mockResolvedValueOnce(input);
        render(<MasterChannelStrip />);

        fireEvent.contextMenu(screen.getByRole('slider', { name: 'Master gain' }));
        fireEvent.click(screen.getByRole('menuitem', { name: 'Enter Value' }));

        await waitFor(() => expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(1));
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith(
            {
                type: 'setMasterGain',
                payload: { gain, expectedPercent: 80 },
            },
            expect.objectContaining({ shouldExecute: expect.any(Function), coalesceWithPrevious: false })
        );
        expect(promptMocks.promptUser).toHaveBeenCalledWith(expect.objectContaining({ initialValue: '−1.9 dB' }));
    });

    it('keeps typed entries separate from a just-recorded drag and from each other', async () => {
        commandMocks.executeUserAppAction.mockImplementationOnce((action) => {
            undoStoreMocks.stackTop = makeRecordedEntry(action);
            return Promise.resolve();
        });
        promptMocks.promptUser.mockResolvedValueOnce('0 dB').mockResolvedValueOnce('-6 dB');
        render(<MasterChannelStrip />);
        const fader = screen.getByTestId('fader');

        fader.setAttribute('data-transient', 'true');
        fireEvent.change(fader, { target: { value: '0.5' } });
        fader.removeAttribute('data-transient');
        fireEvent.change(fader, { target: { value: '0.6' } });
        await waitFor(() => expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(screen.getByTestId('level-value').textContent).toBe('−1.9'));

        fireEvent.contextMenu(fader);
        fireEvent.click(screen.getByRole('menuitem', { name: 'Enter Value' }));
        await waitFor(() => expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(2));
        expect(commandMocks.executeUserAppAction).toHaveBeenNthCalledWith(
            2,
            {
                type: 'setMasterGain',
                payload: { gain: 1, expectedPercent: 80 },
            },
            expect.objectContaining({ shouldExecute: expect.any(Function), coalesceWithPrevious: false })
        );

        fireEvent.contextMenu(fader);
        fireEvent.click(screen.getByRole('menuitem', { name: 'Enter Value' }));
        await waitFor(() => expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(3));
        expect(commandMocks.executeUserAppAction).toHaveBeenNthCalledWith(
            3,
            {
                type: 'setMasterGain',
                payload: { gain: dbToGain(-6), expectedPercent: 80 },
            },
            expect.objectContaining({ shouldExecute: expect.any(Function), coalesceWithPrevious: false })
        );
    });

    it('does not let a typed entry arm coalescing for a later keyboard nudge near startup', async () => {
        const clock = vi.spyOn(performance, 'now').mockReturnValue(250);
        try {
            promptMocks.promptUser.mockResolvedValueOnce('0 dB');
            render(<MasterChannelStrip />);
            const fader = screen.getByRole('slider', { name: 'Master gain' });
            const { setMasterGain } = await import('#/modules/Transport/useCases');

            fireEvent.contextMenu(fader);
            fireEvent.click(screen.getByRole('menuitem', { name: 'Enter Value' }));
            await waitFor(() => expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(1));
            await waitFor(() => expect(setMasterGain).toHaveBeenCalledTimes(2));

            fireEvent.keyDown(fader, { key: 'ArrowUp' });
            fireEvent.keyUp(fader, { key: 'ArrowUp' });
            await waitFor(() => expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(2));
            expect(commandMocks.executeUserAppAction).toHaveBeenNthCalledWith(
                2,
                {
                    type: 'setMasterGain',
                    payload: { gain: 0.81, expectedPercent: 80 },
                },
                { onCommitted: expect.any(Function) }
            );
        } finally {
            clock.mockRestore();
        }
    });

    it('drops an entered value queued behind a prior commit when the project changes before dispatch', async () => {
        let releaseFirstCommit: (() => void) | undefined;
        commandMocks.executeUserAppAction.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    releaseFirstCommit = resolve;
                })
        );
        promptMocks.promptUser.mockResolvedValueOnce('0 dB');
        render(<MasterChannelStrip />);
        const fader = screen.getByRole('slider', { name: 'Master gain' });
        const { setMasterGain } = await import('#/modules/Transport/useCases');

        fireEvent.change(fader, { target: { value: '0.62' } });
        await waitFor(() => expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(1));

        fireEvent.contextMenu(fader);
        fireEvent.click(screen.getByRole('menuitem', { name: 'Enter Value' }));
        await waitFor(() => expect(setMasterGain).toHaveBeenCalledWith(100, true));
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(1);

        promptMocks.projectEpoch += 1;
        storeMocks.transportStoreValue = { masterGain: 40 };
        await act(async () => {
            releaseFirstCommit?.();
        });

        await waitFor(() => expect(setMasterGain).toHaveBeenLastCalledWith(40, true));
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(1);
    });

    it.each([
        { name: 'ContextMenu', key: 'ContextMenu', shiftKey: false },
        { name: 'Shift+F10', key: 'F10', shiftKey: true },
    ])('opens by $name and restores slider focus on Escape', async ({ key, shiftKey }) => {
        render(<MasterChannelStrip />);
        const fader = screen.getByRole('slider', { name: 'Master gain' });
        fader.focus();

        fireEvent.keyDown(fader, { key, shiftKey });

        expect(screen.getByRole('menuitem', { name: 'Reset to Default' })).toHaveFocus();
        act(() => {
            fireEvent.keyDown(document, { key: 'Escape' });
        });

        expect(screen.queryByRole('menu', { name: 'Master gain actions' })).not.toBeInTheDocument();
        expect(fader).toHaveFocus();

        fireEvent.keyDown(fader, { key: 'ArrowUp' });
        fireEvent.keyUp(fader, { key: 'ArrowUp' });
        await waitFor(() =>
            expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith(
                {
                    type: 'setMasterGain',
                    payload: { gain: 0.81, expectedPercent: 80 },
                },
                { onCommitted: expect.any(Function) }
            )
        );
    });

    it.each([
        { opener: 'ContextMenu', openKey: 'ContextMenu', shiftKey: false, activateKey: 'Enter' },
        { opener: 'ContextMenu', openKey: 'ContextMenu', shiftKey: false, activateKey: ' ' },
        { opener: 'Shift+F10', openKey: 'F10', shiftKey: true, activateKey: 'Enter' },
        { opener: 'Shift+F10', openKey: 'F10', shiftKey: true, activateKey: ' ' },
    ])(
        'activates Reset once with $activateKey after $opener opens the menu',
        async ({ openKey, shiftKey, activateKey }) => {
            storeMocks.useStore.mockReturnValue({ masterGain: 60 });
            storeMocks.transportStoreValue = { masterGain: 60 };
            render(<MasterChannelStrip />);
            const fader = screen.getByRole('slider', { name: 'Master gain' });
            fader.focus();

            fireEvent.keyDown(fader, { key: openKey, shiftKey });
            const reset = screen.getByRole('menuitem', { name: 'Reset to Default' });
            expect(reset).toHaveFocus();
            expect(reset.tagName).toBe('BUTTON');

            fireEvent.keyDown(reset, { key: activateKey });
            // jsdom does not synthesize the browser's native button click.
            fireEvent.click(reset);

            await waitFor(() => expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(1));
            expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith(
                {
                    type: 'setMasterGain',
                    payload: { gain: 0.8, expectedPercent: 60 },
                },
                { onCommitted: expect.any(Function) }
            );
            expect(screen.queryByRole('menu', { name: 'Master gain actions' })).not.toBeInTheDocument();
            expect(fader).toHaveFocus();
        }
    );

    it.each(['Enter', ' '])('does not duplicate native button activation for %s', async (key) => {
        storeMocks.useStore.mockReturnValue({ masterGain: 60 });
        storeMocks.transportStoreValue = { masterGain: 60 };
        render(<MasterChannelStrip />);
        const fader = screen.getByRole('slider', { name: 'Master gain' });
        fader.focus();
        fireEvent.keyDown(fader, { key: 'ContextMenu' });

        const resetButton = screen.getByRole('menuitem', { name: 'Reset to Default' });
        resetButton.focus();
        act(() => {
            fireEvent.keyDown(resetButton, { key });
            resetButton.click();
        });

        await waitFor(() => expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(1));
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith(
            {
                type: 'setMasterGain',
                payload: { gain: 0.8, expectedPercent: 60 },
            },
            { onCommitted: expect.any(Function) }
        );
        expect(screen.queryByRole('menu', { name: 'Master gain actions' })).not.toBeInTheDocument();
        expect(fader).toHaveFocus();
    });

    it.each(['Enter', ' '])('keeps native Enter Value button activation separate from Reset for %s', async (key) => {
        promptMocks.promptUser.mockResolvedValueOnce('-6 dB');
        render(<MasterChannelStrip />);
        const fader = screen.getByRole('slider', { name: 'Master gain' });
        fader.focus();
        fireEvent.keyDown(fader, { key: 'ContextMenu' });

        const enterButton = screen.getByRole('menuitem', { name: 'Enter Value' });
        fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Reset to Default' }), { key: 'ArrowDown' });
        expect(enterButton).toHaveFocus();
        act(() => {
            fireEvent.keyDown(enterButton, { key });
            enterButton.click();
        });

        await waitFor(() => expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(1));
        expect(promptMocks.promptUser).toHaveBeenCalledOnce();
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith(
            {
                type: 'setMasterGain',
                payload: { gain: dbToGain(-6), expectedPercent: 80 },
            },
            expect.objectContaining({ shouldExecute: expect.any(Function), coalesceWithPrevious: false })
        );
        expect(screen.queryByRole('menu', { name: 'Master gain actions' })).not.toBeInTheDocument();
        expect(fader).toHaveFocus();
    });

    it('dispatches the settled change through the app action instead of writing the use case directly', async () => {
        render(<MasterChannelStrip />);
        const fader = screen.getByTestId('fader');

        // Flushed inside `act` so the dispatch's promise — and the `finally`
        // that clears `gestureGain` once it resolves — settles before the test
        // makes its assertions, instead of updating the component afterwards.
        await act(async () => {
            fireEvent.change(fader, { target: { value: '0.5' } });
            await Promise.resolve();
        });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith(
            {
                type: 'setMasterGain',
                payload: { gain: 0.5, expectedPercent: 80 },
            },
            { onCommitted: expect.any(Function) }
        );

        // The settle dispatches through the app action rather than writing
        // the use case with the raw target value (50) directly. `setMasterGain`
        // still lands twice: once immediately as the settle drives the engine
        // (50, the released gesture value), and once as the post-settle engine
        // restore back to project truth — still 80, since the store mock
        // never moved.
        const { setMasterGain } = await import('#/modules/Transport/useCases');
        expect(setMasterGain).toHaveBeenCalledTimes(2);
        expect(setMasterGain).toHaveBeenNthCalledWith(1, 50, true);
        expect(setMasterGain).toHaveBeenNthCalledWith(2, 80, true);
    });

    it('drives the fader and the dB readout from the gesture value while the drag is transient', async () => {
        render(<MasterChannelStrip />);
        const fader = screen.getByTestId('fader');
        const { setMasterGain } = await import('#/modules/Transport/useCases');

        fader.setAttribute('data-transient', 'true');
        fireEvent.change(fader, { target: { value: '0.5' } });

        expect(setMasterGain).toHaveBeenCalledWith(50, true);
        // The store mock never moves off `masterGain: 80` — the rendered fader
        // and dB readout tracking the transient sample instead of 0.8/-1.9dB
        // can only come from the component's own gesture-local display state.
        expect(screen.getByTestId('fader')).toHaveValue('0.5');
        expect(screen.getByTestId('level-value').textContent).toBe('−6.0');
    });

    it('drives the engine from a settle with no preceding transient sample before the persisted commit lands', async () => {
        // A keyboard nudge, a double-click, or an alt-click reset settles
        // directly, with no transient sample opening a gesture first. While a
        // persistence barrier holds the queued commit's dispatch open, the
        // engine must already have moved — otherwise the display moves and
        // the audio does not for as long as the barrier holds.
        let resolveDispatch: (() => void) | undefined;
        commandMocks.executeUserAppAction.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    resolveDispatch = resolve;
                })
        );

        render(<MasterChannelStrip />);
        const fader = screen.getByTestId('fader');
        const { setMasterGain } = await import('#/modules/Transport/useCases');

        // Flushed inside `act` only so the queued commit actually reaches
        // `executeUserAppAction` (and captures `resolveDispatch`) — the
        // engine write being asserted next happens synchronously inside the
        // settle branch itself, before this commit is even queued.
        await act(async () => {
            fireEvent.change(fader, { target: { value: '0.62' } });
            await Promise.resolve();
        });

        // Asserted before the dispatch promise is ever resolved: the engine
        // write happens synchronously in the settle branch, not as a
        // consequence of the commit landing.
        expect(setMasterGain).toHaveBeenCalledWith(62, true);

        await act(async () => {
            resolveDispatch?.();
            await Promise.resolve();
        });

        // Once the dispatch lands, the owner restore reasserts project truth
        // (still 80 here — the store mock never moved) exactly as before
        // this fix.
        expect(setMasterGain).toHaveBeenLastCalledWith(80, true);
    });

    it('holds the gesture value until the settled dispatch resolves, then reads the store again', async () => {
        // A dispatch that resolves on its own microtask (the prior version of
        // this test) cannot tell "gesture cleared before the dispatch" from
        // "gesture cleared in `finally`" apart, because both land before the
        // next assertion runs. Holding the promise open lets the test observe
        // the display *while the commit is still in flight*.
        let resolveDispatch: (() => void) | undefined;
        commandMocks.executeUserAppAction.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    resolveDispatch = resolve;
                })
        );

        const { rerender } = render(<MasterChannelStrip />);
        const fader = screen.getByTestId('fader');
        const { setMasterGain } = await import('#/modules/Transport/useCases');

        // The transient sample uses a different value from the settle below:
        // firing `change` twice with an identical string is a same-value
        // no-op for a controlled input's native value tracker, so the second
        // event would never reach `onChange` at all.
        fader.setAttribute('data-transient', 'true');
        fireEvent.change(fader, { target: { value: '0.5' } });

        // Flushed inside `act` so the settled dispatch — chained onto
        // `pendingCommit` — has actually reached `executeUserAppAction` by
        // the time the assertions below run, rather than sitting queued as
        // an unflushed microtask.
        fader.removeAttribute('data-transient');
        await act(async () => {
            fireEvent.change(fader, { target: { value: '0.6' } });
        });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith(
            {
                type: 'setMasterGain',
                payload: { gain: 0.6, expectedPercent: 80 },
            },
            { onCommitted: expect.any(Function) }
        );

        // The settle drives the engine to its own value immediately, ahead
        // of the still-pending dispatch — a persistence barrier must not be
        // able to hold the engine back on the drag's last transient sample
        // (50) while the display has already moved on to the settled value.
        expect(setMasterGain).toHaveBeenLastCalledWith(60, true);

        // The store never moved (still 80), yet the fader and dB readout must
        // keep showing the gesture's 0.6 while the dispatch is still pending
        // — clearing `gestureGain` ahead of the dispatch would snap them back
        // to project truth before the commit has actually landed.
        expect(screen.getByTestId('fader')).toHaveValue('0.6');
        expect(screen.getByTestId('level-value').textContent).toBe('−4.4');

        await act(async () => {
            resolveDispatch?.();
            await Promise.resolve();
        });

        expect(screen.getByTestId('fader')).toHaveValue('0.8');
        // Only once the dispatch has landed does the engine's last word
        // become the restored project truth (80), not the released gesture
        // sample (60).
        expect(setMasterGain).toHaveBeenLastCalledWith(80, true);

        // With the gesture actually cleared, a later store change is what the
        // same fader instance now reads — a `gestureGain` never cleared would
        // keep showing the stale 0.8 forever regardless of what the store says.
        storeMocks.useStore.mockReturnValue({ masterGain: 60 });
        rerender(<MasterChannelStrip />);
        expect(screen.getByTestId('fader')).toHaveValue('0.6');
    });

    it('keeps a newer gesture as the display and engine owner when an earlier settle lands late behind a barrier', async () => {
        let resolveDispatchA: (() => void) | undefined;
        commandMocks.executeUserAppAction.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    resolveDispatchA = resolve;
                })
        );

        render(<MasterChannelStrip />);
        const fader = screen.getByTestId('fader');
        const { setMasterGain } = await import('#/modules/Transport/useCases');

        // Gesture A releases at 0.65 — its settled dispatch (A) stays
        // pending, standing in for the Automerge snapshot transaction a
        // persistence barrier is holding open.
        fader.setAttribute('data-transient', 'true');
        fireEvent.change(fader, { target: { value: '0.65' } });
        fader.removeAttribute('data-transient');
        // A distinct string with the same parsed value as the transient
        // sample above — releasing exactly where the drag left off — since
        // firing `change` twice with an identical string is a same-value
        // no-op for the input's native value tracker. Flushed inside `act`
        // so dispatch A — chained onto `pendingCommit` — has actually
        // reached `executeUserAppAction` before the next assertion runs.
        await act(async () => {
            fireEvent.change(fader, { target: { value: '0.6500' } });
            await Promise.resolve();
        });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(1);

        // The pointer is grabbed again before A lands: this transient sample
        // opens a new gesture, which must own the display and the engine
        // from here on, not A's stale commit whenever it resolves.
        fader.setAttribute('data-transient', 'true');
        fireEvent.change(fader, { target: { value: '0.3' } });

        expect(setMasterGain).toHaveBeenLastCalledWith(30, true);
        expect(screen.getByTestId('fader')).toHaveValue('0.3');

        // A lands: the store settles at 65 (what A's dispatch committed),
        // but gesture B is still open and must keep owning the display and
        // the engine — dropping the token comparison snaps the fader back to
        // 0.65 here instead.
        const engineCallsBeforeResolve = vi.mocked(setMasterGain).mock.calls.length;
        storeMocks.useStore.mockReturnValue({ masterGain: 65 });
        storeMocks.transportStoreValue = { masterGain: 65 };
        await act(async () => {
            resolveDispatchA?.();
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(screen.getByTestId('fader')).toHaveValue('0.3');
        expect(screen.getByTestId('level-value').textContent).toBe('−10.5');
        // A's late-landing continuation re-asserts gesture B's own live
        // sample on the engine — not A's restored project truth (65) — by
        // making exactly one more engine call: the not-owner re-send.
        expect(vi.mocked(setMasterGain).mock.calls.length).toBe(engineCallsBeforeResolve + 1);
        expect(setMasterGain).toHaveBeenLastCalledWith(30, true);
        // The engine is never explicitly set to A's committed value (65)
        // by the stale resolution: the one new call it produces is the
        // resend above, not a restore to A's committed gain.
        const newEngineCalls = vi.mocked(setMasterGain).mock.calls.slice(engineCallsBeforeResolve);
        expect(newEngineCalls).not.toContainEqual([65, true]);

        // Settle B: its dispatch reads `expectedPercent` off the store as it
        // now stands (65, what A's commit landed), not the value that was
        // current when gesture B began.
        fader.removeAttribute('data-transient');
        await act(async () => {
            fireEvent.change(fader, { target: { value: '0.30' } });
            await Promise.resolve();
        });

        expect(commandMocks.executeUserAppAction).toHaveBeenLastCalledWith(
            {
                type: 'setMasterGain',
                payload: { gain: 0.3, expectedPercent: 65 },
            },
            { onCommitted: expect.any(Function) }
        );
    });

    it('lets the newer of two pending settles own the display and engine when the older lands late', async () => {
        let resolveDispatchA: (() => void) | undefined;
        let resolveDispatchB: (() => void) | undefined;
        commandMocks.executeUserAppAction
            .mockImplementationOnce(
                () =>
                    new Promise<void>((resolve) => {
                        resolveDispatchA = resolve;
                    })
            )
            .mockImplementationOnce(
                () =>
                    new Promise<void>((resolve) => {
                        resolveDispatchB = resolve;
                    })
            );

        render(<MasterChannelStrip />);
        const fader = screen.getByTestId('fader');
        const { setMasterGain } = await import('#/modules/Transport/useCases');

        // Gesture A settles at 0.55 — its dispatch (A) stays pending,
        // standing in for a persistence barrier holding the Automerge
        // snapshot open.
        fader.setAttribute('data-transient', 'true');
        fireEvent.change(fader, { target: { value: '0.55' } });
        fader.removeAttribute('data-transient');
        await act(async () => {
            fireEvent.change(fader, { target: { value: '0.550' } });
            await Promise.resolve();
        });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(1);

        // Gesture B opens and settles at 0.45 while A is still pending — B's
        // dispatch chains onto A's still-open commit and has not reached
        // `executeUserAppAction` yet.
        fader.setAttribute('data-transient', 'true');
        fireEvent.change(fader, { target: { value: '0.45' } });
        fader.removeAttribute('data-transient');
        await act(async () => {
            fireEvent.change(fader, { target: { value: '0.450' } });
            await Promise.resolve();
        });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(1);

        // A lands: the store moves to 55 (what A's commit landed) just
        // before resolving it. A's continuation is no longer the owner —
        // B's settle claimed the token first — so it re-asserts B's own
        // displayed value (0.45) instead of restoring A's committed 0.55,
        // and B's now-unblocked dispatch reads that 55 as `expectedPercent`.
        const engineCallsBeforeResolveA = vi.mocked(setMasterGain).mock.calls.length;
        storeMocks.transportStoreValue = { masterGain: 55 };
        await act(async () => {
            resolveDispatchA?.();
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(screen.getByTestId('fader')).toHaveValue('0.45');
        expect(screen.getByTestId('level-value').textContent).toBe('−6.9');
        // Checked by count, not just value, because B's own transient
        // sample already wrote (45, true) to the engine earlier — a
        // resend that silently never fires (a settle that clears
        // `displayedValue` instead of holding B's value) would leave the
        // last call reading right by coincidence.
        expect(vi.mocked(setMasterGain).mock.calls.length).toBe(engineCallsBeforeResolveA + 1);
        expect(setMasterGain).toHaveBeenLastCalledWith(45, true);
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(2);
        expect(commandMocks.executeUserAppAction).toHaveBeenLastCalledWith(
            {
                type: 'setMasterGain',
                payload: { gain: 0.45, expectedPercent: 55 },
            },
            { onCommitted: expect.any(Function) }
        );

        // B lands: the store settles at 45 (what B's commit landed). B
        // still owns the token, so this restores the engine and display
        // from project truth instead of re-asserting a stale sample.
        storeMocks.useStore.mockReturnValue({ masterGain: 45 });
        storeMocks.transportStoreValue = { masterGain: 45 };
        await act(async () => {
            resolveDispatchB?.();
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(screen.getByTestId('fader')).toHaveValue('0.45');
        expect(setMasterGain).toHaveBeenLastCalledWith(45, true);
    });

    it('lets the newest of several keyboard settles own the display and engine when an earlier one lands late', async () => {
        let resolveDispatch1: (() => void) | undefined;
        commandMocks.executeUserAppAction
            .mockImplementationOnce(
                () =>
                    new Promise<void>((resolve) => {
                        resolveDispatch1 = resolve;
                    })
            )
            // Never resolved: the point of this test is the state right
            // after the *first* settle lands, not what happens once the
            // chain drains further. The third settle's dispatch stays
            // chained behind this one and is never itself invoked, so no
            // third mock implementation is queued — one left unconsumed
            // would leak into whichever test runs next.
            .mockImplementationOnce(() => new Promise<void>(() => {}));

        render(<MasterChannelStrip />);
        const fader = screen.getByTestId('fader');
        const { setMasterGain } = await import('#/modules/Transport/useCases');

        // Three keyboard settles in a row — none of them is a transient
        // sample, so none opens a drag gesture — each chaining its dispatch
        // onto the previous one's still-pending commit.
        await act(async () => {
            fireEvent.change(fader, { target: { value: '0.81' } });
            await Promise.resolve();
        });
        await act(async () => {
            fireEvent.change(fader, { target: { value: '0.82' } });
            await Promise.resolve();
        });
        await act(async () => {
            fireEvent.change(fader, { target: { value: '0.83' } });
            await Promise.resolve();
        });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId('fader')).toHaveValue('0.83');

        // The first settle lands: its continuation is no longer the owner —
        // the second and third settles each claimed the token before it
        // resolved — so it re-asserts the newest settle's displayed value
        // (0.83) instead of restoring project truth (81) or clearing the
        // display down to whatever the store now holds.
        storeMocks.transportStoreValue = { masterGain: 81 };
        await act(async () => {
            resolveDispatch1?.();
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(screen.getByTestId('fader')).toHaveValue('0.83');
        expect(screen.getByTestId('level-value').textContent).toBe('−1.6');
        expect(setMasterGain).toHaveBeenLastCalledWith(83, true);
    });

    it('serialises settled dispatches so a later gesture always commits after an earlier one has landed', async () => {
        let resolveDispatchA: (() => void) | undefined;
        commandMocks.executeUserAppAction.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    resolveDispatchA = resolve;
                })
        );

        render(<MasterChannelStrip />);
        const fader = screen.getByTestId('fader');

        // Gesture A settles; dispatch A stays pending.
        fader.setAttribute('data-transient', 'true');
        fireEvent.change(fader, { target: { value: '0.5' } });
        fader.removeAttribute('data-transient');
        await act(async () => {
            fireEvent.change(fader, { target: { value: '0.55' } });
            await Promise.resolve();
        });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(1);

        // Gesture B settles while A is still pending — dispatching without
        // chaining onto `pendingCommit` would let this reach the use case
        // immediately instead of waiting for A's commit to land first, so
        // this flush must still observe only the one call.
        fader.setAttribute('data-transient', 'true');
        fireEvent.change(fader, { target: { value: '0.4' } });
        fader.removeAttribute('data-transient');
        await act(async () => {
            fireEvent.change(fader, { target: { value: '0.45' } });
            await Promise.resolve();
        });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(1);

        // A lands, moving the store to 55 — B's now-unblocked dispatch has
        // to read `expectedPercent` off the store as it stands at that point.
        storeMocks.transportStoreValue = { masterGain: 55 };
        await act(async () => {
            resolveDispatchA?.();
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(2);
        expect(commandMocks.executeUserAppAction).toHaveBeenLastCalledWith(
            {
                type: 'setMasterGain',
                payload: { gain: 0.45, expectedPercent: 55 },
            },
            { onCommitted: expect.any(Function) }
        );
    });

    it('restores the engine from project truth once a settled dispatch resolves a conflict `executeUserAppAction` swallowed', async () => {
        render(<MasterChannelStrip />);
        const fader = screen.getByTestId('fader');
        const { setMasterGain } = await import('#/modules/Transport/useCases');

        fader.setAttribute('data-transient', 'true');
        fireEvent.change(fader, { target: { value: '0.7' } });

        // Something else moves the master fader mid-gesture: by the time the
        // settle fires, both the display store and `transportStore.value`
        // (what `restoreEngineFromProjectTruth` actually reads) report 60.
        // `executeUserAppAction` resolving here stands in for it having
        // folded the resulting `AppActionConflictError` into a toast, which
        // is exactly the outcome that leaves only a `finally` to run.
        storeMocks.useStore.mockReturnValue({ masterGain: 60 });
        storeMocks.transportStoreValue = { masterGain: 60 };

        // A different value from the transient sample above — firing `change`
        // twice with an identical string is a same-value no-op for a
        // controlled input's native value tracker, so the settle event would
        // never reach `onChange` at all.
        fader.removeAttribute('data-transient');
        await act(async () => {
            fireEvent.change(fader, { target: { value: '0.75' } });
            await Promise.resolve();
        });

        // `expectedPercent` is read off the store at dispatch time, not
        // captured back when the gesture opened — so it names 60, the value
        // the store already holds by the time this settle's commit actually
        // reads it, not the 80 the store stood at when the drag began.
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith(
            {
                type: 'setMasterGain',
                payload: { gain: 0.75, expectedPercent: 60 },
            },
            { onCommitted: expect.any(Function) }
        );
        // The engine's last word has to be the diverged store value (60), not
        // the released gesture sample (70) the transient half last wrote —
        // removing the restore call leaves the engine's last call at (70, true).
        expect(setMasterGain).toHaveBeenLastCalledWith(60, true);
    });

    it('should display correct dB value for gain 80', () => {
        render(<MasterChannelStrip />);
        // The real gain law (`20 * log10(linear)`), not the old hand-rolled
        // `(masterGain / 80 - 1) * 12` formula that reported "0.0 dB" here.
        // True unity is masterGain 100 (linear 1.0); 80 is about -1.9 dB.
        expect(screen.getByTestId('level-value').textContent).toBe('−1.9');
    });

    it('should display -∞ when master gain is 0', () => {
        storeMocks.useStore.mockReturnValueOnce({ masterGain: 0 });

        render(<MasterChannelStrip />);

        expect(screen.getByTestId('level-value')).toHaveTextContent('−∞');
    });

    it('should display 0.0 dB at true unity (masterGain 100)', () => {
        storeMocks.useStore.mockReturnValueOnce({ masterGain: 100 });

        render(<MasterChannelStrip />);

        expect(screen.getByTestId('level-value').textContent).toBe('0.0');
    });

    it('should compute a negative dB value for a below-unity gain', () => {
        storeMocks.useStore.mockReturnValueOnce({ masterGain: 40 });

        render(<MasterChannelStrip />);

        expect(screen.getByTestId('level-value').textContent).toBe('−8.0');
    });

    it('should scale master gain to the 0-1 fader range', () => {
        render(<MasterChannelStrip />);

        expect(screen.getByTestId('fader')).toHaveValue('0.8');
    });

    it('gives the master fader real travel up to the +6 dB ceiling instead of dead space above unity', () => {
        render(<MasterChannelStrip />);

        expect(Number(screen.getByTestId('fader').getAttribute('data-max'))).toBeCloseTo(FADER_MAX_GAIN, 5);
    });

    it('passes coalesceWithPrevious when a double-click reset directly follows a groove tap settle', async () => {
        render(<MasterChannelStrip />);
        const fader = screen.getByTestId('fader');

        // The groove tap settle really changes the master gain, so its dispatch
        // records an undo entry. The dispatch mock is where the test models that
        // recording — pushing an action entry whose `action` IS the object this
        // dispatch received, the way `createUndoEntry` stores it by reference —
        // because the transport store mock never moves. Without it the gate
        // correctly stays cold and the reset below would not coalesce with
        // anything.
        commandMocks.executeUserAppAction.mockImplementationOnce((action) => {
            undoStoreMocks.stackTop = makeRecordedEntry(action);
            return Promise.resolve();
        });

        fader.setAttribute('data-transient', 'true');
        fireEvent.change(fader, { target: { value: '0.5' } });
        fader.removeAttribute('data-transient');
        await act(async () => {
            fireEvent.change(fader, { target: { value: '0.6' } });
            await Promise.resolve();
        });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith(
            {
                type: 'setMasterGain',
                payload: { gain: 0.6, expectedPercent: 80 },
            },
            { onCommitted: expect.any(Function) }
        );

        await act(async () => {
            fireEvent.change(fader, { target: { value: '1.0' } });
            await Promise.resolve();
        });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith(
            {
                type: 'setMasterGain',
                payload: { gain: 1, expectedPercent: 80 },
            },
            { coalesceWithPrevious: true, onCommitted: expect.any(Function) }
        );
    });

    it('records menu Reset separately from a completed master-gain drag', async () => {
        storeMocks.useStore.mockReturnValue({ masterGain: 50 });
        storeMocks.transportStoreValue = { masterGain: 50 };
        commandMocks.executeUserAppAction.mockImplementationOnce((action) => {
            undoStoreMocks.stackTop = makeRecordedEntry(action);
            storeMocks.transportStoreValue = { masterGain: 60 };
            return Promise.resolve();
        });

        render(<MasterChannelStrip />);
        const fader = screen.getByRole('slider', { name: 'Master gain' });
        fader.setAttribute('data-transient', 'true');
        fireEvent.change(fader, { target: { value: '0.55' } });
        fader.removeAttribute('data-transient');
        await act(async () => {
            fireEvent.change(fader, { target: { value: '0.6' } });
            await Promise.resolve();
        });

        expect(commandMocks.executeUserAppAction).toHaveBeenNthCalledWith(
            1,
            {
                type: 'setMasterGain',
                payload: { gain: 0.6, expectedPercent: 50 },
            },
            { onCommitted: expect.any(Function) }
        );

        fireEvent.contextMenu(fader);
        await act(async () => {
            fireEvent.click(screen.getByRole('menuitem', { name: 'Reset to Default' }));
        });

        expect(commandMocks.executeUserAppAction).toHaveBeenNthCalledWith(
            2,
            {
                type: 'setMasterGain',
                payload: { gain: 0.8, expectedPercent: 60 },
            },
            { onCommitted: expect.any(Function) }
        );
    });

    it('keeps menu Reset separate when the prior drag records after Reset queues', async () => {
        storeMocks.useStore.mockReturnValue({ masterGain: 50 });
        storeMocks.transportStoreValue = { masterGain: 50 };
        let releaseDragCommit: (() => void) | undefined;
        commandMocks.executeUserAppAction.mockImplementationOnce(
            (action) =>
                new Promise<void>((resolve) => {
                    releaseDragCommit = () => {
                        undoStoreMocks.stackTop = makeRecordedEntry(action);
                        storeMocks.transportStoreValue = { masterGain: 60 };
                        resolve();
                    };
                })
        );

        render(<MasterChannelStrip />);
        const fader = screen.getByRole('slider', { name: 'Master gain' });
        fader.setAttribute('data-transient', 'true');
        fireEvent.change(fader, { target: { value: '0.55' } });
        fader.removeAttribute('data-transient');
        await act(async () => {
            fireEvent.change(fader, { target: { value: '0.6' } });
        });

        fireEvent.contextMenu(fader);
        fireEvent.click(screen.getByRole('menuitem', { name: 'Reset to Default' }));
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(1);

        await act(async () => {
            releaseDragCommit?.();
        });

        expect(commandMocks.executeUserAppAction).toHaveBeenNthCalledWith(
            2,
            {
                type: 'setMasterGain',
                payload: { gain: 0.8, expectedPercent: 60 },
            },
            { onCommitted: expect.any(Function) }
        );
    });

    it('arms the double-click reset to coalesce when the groove tap settle recorded an undo entry', async () => {
        undoStoreMocks.stackTop = { marker: 'older-entry' };
        let resolveSettleDispatch = (): void => undefined;
        commandMocks.executeUserAppAction.mockImplementationOnce(
            (action) =>
                new Promise<void>((resolve) => {
                    // The write records as the dispatch resolves: the fake
                    // stack top becomes an action entry whose `action` IS this
                    // dispatch's object — what `createUndoEntry` stores by
                    // reference in production.
                    resolveSettleDispatch = () => {
                        undoStoreMocks.stackTop = makeRecordedEntry(action);
                        resolve();
                    };
                })
        );

        render(<MasterChannelStrip />);
        const fader = screen.getByTestId('fader');

        // Groove tap: transient opens the gesture, settle dispatches and is
        // held open the way a persistence barrier holds the snapshot write.
        fader.setAttribute('data-transient', 'true');
        fireEvent.change(fader, { target: { value: '0.5' } });
        fader.removeAttribute('data-transient');
        await act(async () => {
            fireEvent.change(fader, { target: { value: '0.6' } });
            await Promise.resolve();
        });
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(1);

        // The settle's write lands and records: the undo stack's top moves to
        // this settle's own entry.
        await act(async () => {
            resolveSettleDispatch();
            await Promise.resolve();
            await Promise.resolve();
        });

        // The double-click reset, a discrete settle inside the window, may
        // join the settle only because the settle recorded.
        await act(async () => {
            fireEvent.change(fader, { target: { value: '1' } });
            await Promise.resolve();
        });

        expect(commandMocks.executeUserAppAction).toHaveBeenLastCalledWith(
            { type: 'setMasterGain', payload: { gain: 1, expectedPercent: 80 } },
            { coalesceWithPrevious: true, onCommitted: expect.any(Function) }
        );
    });

    it('leaves the double-click reset uncoalesced when the groove tap settled unchanged and recorded nothing', async () => {
        undoStoreMocks.stackTop = { marker: 'older-entry' };
        let resolveSettleDispatch = (): void => undefined;
        commandMocks.executeUserAppAction.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    resolveSettleDispatch = resolve;
                })
        );

        render(<MasterChannelStrip />);
        const fader = screen.getByTestId('fader');

        // The jittered first click: the transient samples somewhere else
        // (0.5), then the gesture settles back at the unchanged 0.8 — the
        // zero-change payload production's `handleSetMasterGain.isNoop`
        // swallows, so the dispatch records nothing. The transient must
        // differ from the fader's rendered value and the settle from the
        // transient, or the input's native value tracker drops the event
        // without ever reaching `onChange`.
        fader.setAttribute('data-transient', 'true');
        fireEvent.change(fader, { target: { value: '0.5' } });
        fader.removeAttribute('data-transient');
        await act(async () => {
            fireEvent.change(fader, { target: { value: '0.8' } });
            await Promise.resolve();
        });
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(1);

        // The dispatch lands and records nothing: the stack top stands.
        await act(async () => {
            resolveSettleDispatch();
            await Promise.resolve();
            await Promise.resolve();
        });

        // The double-click reset, inside the window: with nothing recorded the
        // gate must stay cold and the reset must be its own undo step.
        await act(async () => {
            fireEvent.change(fader, { target: { value: '1' } });
            await Promise.resolve();
        });

        expect(commandMocks.executeUserAppAction).toHaveBeenLastCalledWith(
            {
                type: 'setMasterGain',
                payload: { gain: 1, expectedPercent: 80 },
            },
            { onCommitted: expect.any(Function) }
        );
    });

    it('does not arm coalescing when a foreign setMasterGain records inside the held-open settle window', async () => {
        // The demonstrated false arm: the settle's dispatch await is held open
        // by the persistence barrier and the storage transaction, and a FOREIGN
        // setMasterGain — an action-bridge set or an Auto-Fix Mix move — lands
        // and records inside that window. The stack top moves, but it is not
        // this settle's entry, so the reference check must leave the stamp
        // cold: arming here would let one Cmd+Z revert the foreign edit
        // together with the user's reset.
        undoStoreMocks.stackTop = { marker: 'older-entry' };
        let resolveSettleDispatch = (): void => undefined;
        commandMocks.executeUserAppAction.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    resolveSettleDispatch = resolve;
                })
        );

        render(<MasterChannelStrip />);
        const fader = screen.getByTestId('fader');

        // Groove tap: transient opens the gesture, settle dispatches and is
        // held open the way a persistence barrier holds the snapshot write.
        fader.setAttribute('data-transient', 'true');
        fireEvent.change(fader, { target: { value: '0.5' } });
        fader.removeAttribute('data-transient');
        await act(async () => {
            fireEvent.change(fader, { target: { value: '0.6' } });
            await Promise.resolve();
        });
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(1);

        // While the settle's dispatch is still open, a foreign setMasterGain
        // lands and records: the top moves, to an entry that is not this
        // settle's.
        await act(async () => {
            undoStoreMocks.stackTop = makeRecordedEntry({
                type: 'setMasterGain',
                payload: { gain: 0.25, expectedPercent: 80 },
            });
        });

        // The settle resolves having recorded nothing — its value matched the
        // store, so the zero-change handler swallowed it.
        await act(async () => {
            resolveSettleDispatch();
            await Promise.resolve();
            await Promise.resolve();
        });

        // The double-click reset inside the window must be its own undo step.
        await act(async () => {
            fireEvent.change(fader, { target: { value: '1' } });
            await Promise.resolve();
        });

        expect(commandMocks.executeUserAppAction).toHaveBeenLastCalledWith(
            {
                type: 'setMasterGain',
                payload: { gain: 1, expectedPercent: 80 },
            },
            { onCommitted: expect.any(Function) }
        );
    });

    /**
     * A discrete keyboard settle records too — the entry it pushes is exactly
     * as real as a gesture settle's — but it must not re-arm the coalescing
     * window: only a gesture settle's own recording arms. Re-arming from a
     * nudge would chain the next burst of nudges into one undo group, and a
     * single nudge could no longer be stepped back alone.
     */
    it('does not arm coalescing when a discrete keyboard settle recorded, so the next nudge stays its own undo step', async () => {
        undoStoreMocks.stackTop = { marker: 'older-entry' };
        // The first nudge — a settle with no gesture open — records: the fake
        // stack top becomes an action entry whose `action` IS this dispatch's
        // object, the way `createUndoEntry` stores it.
        commandMocks.executeUserAppAction.mockImplementationOnce((action) => {
            undoStoreMocks.stackTop = makeRecordedEntry(action);
            return Promise.resolve();
        });

        render(<MasterChannelStrip />);
        const fader = screen.getByTestId('fader');

        await act(async () => {
            fireEvent.change(fader, { target: { value: '0.5' } });
            await Promise.resolve();
        });
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(1);
        expect(commandMocks.executeUserAppAction).toHaveBeenNthCalledWith(
            1,
            {
                type: 'setMasterGain',
                payload: { gain: 0.5, expectedPercent: 80 },
            },
            { onCommitted: expect.any(Function) }
        );

        // The second nudge, well inside the 500 ms window: the recording
        // first nudge must not have armed the window, so this one joins
        // nothing and undo steps back one nudge at a time.
        await act(async () => {
            fireEvent.change(fader, { target: { value: '0.6' } });
            await Promise.resolve();
        });

        expect(commandMocks.executeUserAppAction).toHaveBeenNthCalledWith(
            2,
            {
                type: 'setMasterGain',
                payload: { gain: 0.6, expectedPercent: 80 },
            },
            { onCommitted: expect.any(Function) }
        );
    });
});
