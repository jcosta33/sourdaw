import { type ReactElement, useLayoutEffect, useRef } from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { dbToGain } from '#/utils/audioLevelLaw';

import { useTracks } from '../../../hooks/useTracks';
import { SendsEditor } from '../SendsEditor';

import type { Track } from '../../../../models/TrackViewTypes';

const mockPreviewSend = vi.fn();
const mockExecuteAppAction = vi.fn<(action: unknown) => Promise<void>>();

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    isAppActionConflictError: vi.fn(() => false),
    commitUndoEntry: vi.fn(),
    createUndoEntry: vi.fn(),
    commitRedoInverseCapture: vi.fn(),
    readUndoEntryForInverse: vi.fn<typeof import('#/modules/Command/useCases').readUndoEntryForInverse>(() => null),
    describeAppActionRefusal: vi.fn(),
    isAppActionAdmissionRefusal: vi.fn(),
    executeUserAppAction: vi.fn().mockResolvedValue(undefined),
    getExecutableAppActionEffect: vi.fn(() => null),
    executeAppAction: (action: unknown) => mockExecuteAppAction(action),
    executeAppActionBatch: vi.fn().mockResolvedValue([]),
    pushUndoEntry: vi.fn(),
    REDO_NOT_APPLIED: Symbol('REDO_NOT_APPLIED'),
    UNDO_CONFLICT: Symbol('UNDO_CONFLICT'),
    isAppActionCommittedError: vi.fn(() => false),
    resetActionReplayAuthority: vi.fn(),
    syncActionReplayMetadata: vi.fn(),
}));

vi.mock('#/modules/Routing/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Routing/useCases')>();
    return {
        ...actual,
        setSend: (...args: unknown[]) => mockPreviewSend(...args),
        removeSend: vi.fn(),
    };
});

const source: Track = {
    id: 'track-1',
    name: 'Kick',
    kind: 'audio',
    muted: false,
    soloed: false,
    armed: false,
    gain: 1,
    pan: 0,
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
const reverb: Track = { ...source, id: 'bus-1', name: 'Reverb', kind: 'bus' };
const silentSend = { busId: 'bus-1', level: 0, preFader: false };

const writeProject = (sends: Track['sends'], kind: Track['kind'] = 'audio'): void => {
    trackStore.set({ tracks: [{ ...source, kind, sends }, reverb], selectedTrackId: null, ghostClips: [] });
};

const InspectedSends = (): ReactElement | null => {
    const { tracks } = useTracks();
    const track = tracks.find((candidate) => candidate.id === source.id);
    return track ? <SendsEditor track={track} /> : null;
};

const FieldTakingFocus = (): ReactElement => {
    const fieldRef = useRef<HTMLInputElement>(null);
    useLayoutEffect(() => {
        fieldRef.current?.focus();
    }, []);
    return <input ref={fieldRef} aria-label="Elsewhere" />;
};

/** The sends, with a field that takes focus in the same commit that takes the last send away. */
const SendsBesideNewField = (): ReactElement | null => {
    const { tracks } = useTracks();
    const track = tracks.find((candidate) => candidate.id === source.id);
    if (!track) {
        return null;
    }
    return (
        <>
            {track.sends.length === 0 ? <FieldTakingFocus /> : null}
            <SendsEditor track={track} />
        </>
    );
};

const addKey = (): HTMLElement => screen.getByRole('button', { name: 'Add send' });
const sendSlider = (): HTMLElement => screen.getByRole('slider', { name: 'Send to Reverb' });

const chooseReverb = async (): Promise<void> => {
    fireEvent.pointerDown(addKey(), { button: 0, ctrlKey: false });
    await act(async () => {
        fireEvent.click(screen.getByRole('menuitem', { name: 'Reverb' }));
    });
};

describe('SendsEditor focus and presses', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockExecuteAppAction.mockResolvedValue(undefined);
    });

    it.each(['audio', 'bus'] as const)(
        'moves focus to the new slider after a bus is chosen on a %s track',
        async (kind) => {
            writeProject([], kind);
            mockExecuteAppAction.mockImplementationOnce(() => {
                writeProject([silentSend], kind);
                return Promise.resolve();
            });
            render(<InspectedSends />);
            const key = addKey();

            await chooseReverb();

            await waitFor(() => expect(sendSlider()).toHaveFocus());
            expect(sendSlider()).toHaveAttribute('aria-valuenow', '0');
            expect(addKey()).toBe(key);
        }
    );

    it('moves focus to the new slider when the send lands after the menu has closed', async () => {
        writeProject([]);
        let land: () => void = () => undefined;
        mockExecuteAppAction.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    land = () => {
                        writeProject([silentSend]);
                        resolve();
                    };
                })
        );
        render(<InspectedSends />);

        await chooseReverb();
        await waitFor(() => expect(addKey()).toHaveFocus());
        await act(async () => land());

        expect(sendSlider()).toHaveFocus();
    });

    it('leaves focus on the add key when the send is refused', async () => {
        writeProject([]);
        mockExecuteAppAction.mockRejectedValueOnce(new Error('conflict'));
        render(<InspectedSends />);

        await chooseReverb();

        await waitFor(() => expect(addKey()).toHaveFocus());
        expect(screen.queryByRole('slider')).not.toBeInTheDocument();
    });

    it('does not move focus when a refused send turns up later', async () => {
        writeProject([]);
        mockExecuteAppAction.mockRejectedValueOnce(new Error('conflict'));
        render(<InspectedSends />);
        await chooseReverb();
        await waitFor(() => expect(addKey()).toHaveFocus());

        await act(async () => writeProject([silentSend]));

        expect(sendSlider()).toBeInTheDocument();
        expect(addKey()).toHaveFocus();
    });

    it('does not move focus to a late send once focus has left the add key', async () => {
        writeProject([]);
        mockExecuteAppAction.mockImplementationOnce(() => new Promise<void>(() => undefined));
        render(
            <>
                <button type="button">Elsewhere</button>
                <InspectedSends />
            </>
        );
        await chooseReverb();
        await waitFor(() => expect(addKey()).toHaveFocus());
        act(() => screen.getByRole('button', { name: 'Elsewhere' }).focus());
        act(() => addKey().focus());

        await act(async () => writeProject([silentSend]));

        expect(sendSlider()).toBeInTheDocument();
        expect(addKey()).toHaveFocus();
    });

    it('moves focus to the add key when the row holding it goes', () => {
        writeProject([silentSend]);
        render(<InspectedSends />);
        act(() => sendSlider().focus());

        act(() => writeProject([]));

        expect(addKey()).toHaveFocus();
    });

    it('leaves focus where it is when a row without it goes', () => {
        writeProject([silentSend]);
        render(
            <>
                <button type="button">Elsewhere</button>
                <InspectedSends />
            </>
        );
        const elsewhere = screen.getByRole('button', { name: 'Elsewhere' });
        act(() => sendSlider().focus());
        act(() => elsewhere.focus());

        act(() => writeProject([]));

        expect(elsewhere).toHaveFocus();
    });

    it('leaves focus with what took it in the commit that removed the focused row', () => {
        writeProject([silentSend]);
        render(<SendsBesideNewField />);
        act(() => sendSlider().focus());

        act(() => writeProject([]));

        expect(screen.getByRole('textbox', { name: 'Elsewhere' })).toHaveFocus();
    });

    it('opens the row menu from the focused slider and hands focus back to it', () => {
        writeProject([silentSend]);
        render(<InspectedSends />);
        act(() => sendSlider().focus());

        fireEvent.keyDown(sendSlider(), { key: 'F10', shiftKey: true });
        const entry = screen.getByRole('menuitemcheckbox', { name: 'Pre-fader' });
        expect(entry).toHaveFocus();
        act(() => {
            fireEvent.click(entry);
        });

        expect(sendSlider()).toHaveFocus();
    });

    it('keeps the Post key drawn while the row menu holds focus', () => {
        writeProject([silentSend]);
        render(<InspectedSends />);
        const key = screen.getByRole('button', { name: 'Toggle send to Reverb pre-fader' });
        act(() => sendSlider().focus());
        expect(key.parentElement).toHaveClass('opacity-0');

        fireEvent.keyDown(sendSlider(), { key: 'F10', shiftKey: true });

        expect(screen.getByRole('menuitemcheckbox', { name: 'Pre-fader' })).toHaveFocus();
        expect(key.parentElement).not.toHaveClass('opacity-0');
    });

    it('moves focus to the add key when the row goes while its menu holds focus', () => {
        writeProject([silentSend]);
        render(<InspectedSends />);
        act(() => sendSlider().focus());
        fireEvent.keyDown(sendSlider(), { key: 'F10', shiftKey: true });
        expect(screen.getByRole('menuitemcheckbox', { name: 'Pre-fader' })).toHaveFocus();

        act(() => writeProject([]));

        expect(addKey()).toHaveFocus();
    });

    it('leaves focus where it is when a send goes after its typed level has closed', async () => {
        writeProject([silentSend]);
        render(
            <>
                <input aria-label="Elsewhere" />
                <InspectedSends />
            </>
        );
        act(() => sendSlider().focus());
        fireEvent.doubleClick(sendSlider());
        const field = screen.getByDisplayValue('-∞');
        expect(field).toHaveFocus();
        fireEvent.change(field, { target: { value: '-6' } });
        await act(async () => {
            fireEvent.keyDown(field, { key: 'Enter' });
        });
        expect(field).not.toBeInTheDocument();
        const elsewhere = screen.getByRole('textbox', { name: 'Elsewhere' });
        act(() => elsewhere.focus());

        act(() => writeProject([]));

        expect(screen.queryByRole('slider')).not.toBeInTheDocument();
        expect(elsewhere).toHaveFocus();
    });

    const typeLevel = async (text: string): Promise<void> => {
        fireEvent.doubleClick(sendSlider());
        fireEvent.change(screen.getByRole('textbox'), { target: { value: text } });
        await act(async () => {
            fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
        });
    };

    it.each([
        { typed: '-6', level: dbToGain(-6) },
        { typed: '-12.5 dB', level: dbToGain(-12.5) },
        { typed: '-inf', level: 0 },
        { typed: '-70', level: 0 },
        { typed: '+6', level: 1 },
        { typed: '-6,5', level: dbToGain(-6.5) },
        { typed: '\u22126', level: dbToGain(-6) },
    ])('reads a typed $typed as decibels and writes it once', async ({ typed, level }) => {
        writeProject([{ ...silentSend, level: 0.5 }]);
        render(<InspectedSends />);

        await typeLevel(typed);

        expect(mockExecuteAppAction.mock.calls).toEqual([
            [
                {
                    type: 'setSend',
                    payload: {
                        trackId: 'track-1',
                        busId: 'bus-1',
                        level: expect.closeTo(level, 8),
                        expectedLevel: 0.5,
                        expectedPreFader: false,
                    },
                },
            ],
        ]);
        expect(sendSlider()).toHaveFocus();
    });

    it.each(['', 'loud', '-6 dBFS', '1e3', '-6.0'])('writes nothing for %j over a -6.0 dB send', async (typed) => {
        writeProject([{ ...silentSend, level: 0.5 }]);
        render(<InspectedSends />);
        fireEvent.doubleClick(sendSlider());
        expect(screen.getByRole('textbox')).toHaveValue('-6.0');
        fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });

        await typeLevel(typed);

        expect(mockExecuteAppAction).not.toHaveBeenCalled();
        expect(mockPreviewSend).not.toHaveBeenCalled();
    });

    it('writes nothing for a field left as it opened after the level changed elsewhere', async () => {
        writeProject([{ ...silentSend, level: 0.5 }]);
        render(<InspectedSends />);
        fireEvent.doubleClick(sendSlider());
        act(() => writeProject([{ ...silentSend, level: 0.25 }]));
        const field = screen.getByRole('textbox');
        expect(screen.getByText('-12.0 dB')).toBeInTheDocument();
        expect(field).toHaveValue('-6.0');

        await act(async () => {
            fireEvent.keyDown(field, { key: 'Enter' });
        });

        expect(mockExecuteAppAction).not.toHaveBeenCalled();
        expect(mockPreviewSend).not.toHaveBeenCalled();
    });

    it('does not move the level on a Ctrl-click on a Mac, and still does on a plain press', () => {
        const platform = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel');
        writeProject([{ ...silentSend, level: 0.5 }]);
        render(<InspectedSends />);
        const root = sendSlider().closest('[data-slot="slider"]');
        if (!(root instanceof HTMLElement)) {
            throw new TypeError('The send slider has no root');
        }
        Object.assign(root, { setPointerCapture: () => undefined, hasPointerCapture: () => false });
        vi.spyOn(root, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 20));

        fireEvent.pointerDown(root, { pointerId: 1, button: 0, ctrlKey: true, clientX: 10 });
        expect(mockPreviewSend).not.toHaveBeenCalled();

        fireEvent.pointerDown(root, { pointerId: 2, button: 0, clientX: 10 });
        expect(mockPreviewSend).toHaveBeenCalledOnce();
        platform.mockRestore();
    });
});
