import { act, render, screen, fireEvent, type RenderResult } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';
import { dbToGain, levelToSendPosition, sendPositionToLevel } from '#/utils/audioLevelLaw';

import { SendsSection } from '../SendsSection';

import type { Track } from '../../../../models/TrackViewTypes';

const mocks = vi.hoisted(() => ({
    previewSend: vi.fn(),
    engineRemoveSend: vi.fn(),
    executeAppAction: vi.fn(),
    tracks: [] as Track[],
}));

// Only the engine preview and the dispatch are doubled; the action builders and
// the destination filter under test are the real ones.
vi.mock('#/modules/Routing/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Routing/useCases')>()),
    setSend: mocks.previewSend,
    removeSend: mocks.engineRemoveSend,
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeAppAction: mocks.executeAppAction,
}));

vi.mock('../../../hooks/useTracks', () => ({
    useTracks: () => ({ tracks: mocks.tracks, selectedTrackId: null }),
}));

const baseTrack: Track = {
    id: 'track-1',
    name: 'Track 1',
    kind: 'audio',
    muted: false,
    soloed: false,
    armed: false,
    gain: 0.8,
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
    height: 80,
    outputId: 'master',
    automationMode: 'read',
    groupId: null,
    soloSafe: false,
    notes: '',
    inputId: null,
    activeAlternativeId: 'alt-1',
    alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
    vcaGroupId: null,
    midiOutputTrackId: null,
    followChordTrack: false,
};

const makeBus = (overrides: Partial<Track> = {}): Track => ({
    ...baseTrack,
    id: 'bus-1',
    kind: 'bus',
    name: 'Bus',
    ...overrides,
});

// A level commit reads the send the project holds, so the edited track is put
// in the project exactly as it is rendered.
const renderInProject = (track: Track): RenderResult => {
    trackStore.set({ tracks: [track, ...mocks.tracks], selectedTrackId: null, ghostClips: [] });
    return render(<SendsSection track={track} />);
};

const sendSlider = (busName: string): HTMLElement => screen.getByRole('slider', { name: `Send to ${busName}` });

const typeLevel = async (busName: string, text: string): Promise<void> => {
    fireEvent.doubleClick(sendSlider(busName));
    const box = screen.getByRole('textbox');
    fireEvent.change(box, { target: { value: text } });
    await act(async () => {
        fireEvent.keyDown(box, { key: 'Enter' });
    });
};

/** jsdom lays nothing out, so the send's bar gets a 100px box and a pointer capture it can hold. */
const layOutSendBar = (busName: string): HTMLElement => {
    const root = sendSlider(busName).closest('[data-slot="slider"]');
    if (!(root instanceof HTMLElement)) {
        throw new TypeError('Missing Slider root');
    }
    let captured = false;
    Object.defineProperties(root, {
        setPointerCapture: { configurable: true, value: () => (captured = true) },
        releasePointerCapture: { configurable: true, value: () => (captured = false) },
        hasPointerCapture: { configurable: true, value: () => captured },
    });
    vi.spyOn(root, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 26));
    return root;
};

describe('SendsSection', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.previewSend.mockReset();
        mocks.executeAppAction.mockReset();
        mocks.executeAppAction.mockResolvedValue(undefined);
        mocks.tracks = [];
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('says None under its heading when the project has no buses', () => {
        render(<SendsSection track={baseTrack} />);

        expect(screen.getByRole('heading', { name: 'Sends' })).toBeInTheDocument();
        expect(screen.getByText('None')).toBeInTheDocument();
        expect(screen.queryByRole('slider')).not.toBeInTheDocument();
    });

    it('renders one send row per bus, labeled with the bus name and current send level', () => {
        mocks.tracks = [makeBus({ id: 'bus-1', name: 'Reverb' }), makeBus({ id: 'bus-2', name: 'Delay' })];
        const track: Track = { ...baseTrack, sends: [{ busId: 'bus-1', level: 0.5, preFader: false }] };

        render(<SendsSection track={track} />);

        expect(screen.getByText('Reverb')).toBeInTheDocument();
        expect(screen.getByText('Delay')).toBeInTheDocument();
        // FX-7: the control is linear in dB, not in amplitude. A stored level of
        // 0.5 is -6.02 dB, which sits near the top of a -60 dB travel (~90),
        // not at the midpoint the old linear law put it at.
        expect(screen.getByRole('slider', { name: 'Send to Reverb' })).toHaveAttribute('aria-valuenow', '90');
        // No matching send entry for bus-2 -> defaults to 0.
        expect(screen.getByRole('slider', { name: 'Send to Delay' })).toHaveAttribute('aria-valuenow', '0');
    });

    it.each([
        { level: 0.5, figure: '−6.0', spoken: '−6.0 dB' },
        { level: 0, figure: 'Off', spoken: 'Off' },
        { level: 1, figure: '0.0', spoken: '0.0 dB' },
        // A hair under unity must not read as a minus zero.
        { level: 0.999, figure: '0.0', spoken: '0.0 dB' },
    ])('reads a stored level of $level as $figure', ({ level, figure, spoken }) => {
        mocks.tracks = [makeBus({ id: 'bus-1', name: 'Reverb' })];

        render(<SendsSection track={{ ...baseTrack, sends: [{ busId: 'bus-1', level, preFader: false }] }} />);

        expect(screen.getByText(figure)).toBeInTheDocument();
        expect(sendSlider('Reverb')).toHaveAttribute('aria-valuetext', spoken);
    });

    it.each([true, false])('writes Pre after the name only for a pre-fader send (pre-fader: %s)', (preFader) => {
        mocks.tracks = [makeBus({ id: 'bus-1', name: 'Reverb' })];
        const track: Track = { ...baseTrack, sends: [{ busId: 'bus-1', level: 0.5, preFader }] };

        render(<SendsSection track={track} />);

        const row = screen.getByRole('group', { name: preFader ? 'Reverb, pre-fader' : 'Reverb' });
        expect(row).toHaveTextContent(preFader ? 'ReverbPre−6.0' : 'Reverb−6.0');
    });

    it.each([
        { typed: '-17.3', level: dbToGain(-17.3) },
        { typed: '−17.3', level: dbToGain(-17.3) },
        { typed: '-59.9', level: dbToGain(-59.9) },
        { typed: '-60', level: 0 },
        { typed: '-80', level: 0 },
        { typed: '0', level: 1 },
        { typed: '+3', level: 1 },
        { typed: 'off', level: 0 },
        { typed: '-inf', level: 0 },
        { typed: '−∞', level: 0 },
    ])('writes a typed “$typed” as exactly that level in one setSend', async ({ typed, level }) => {
        mocks.tracks = [makeBus({ id: 'bus-1', name: 'Reverb' })];
        renderInProject({ ...baseTrack, id: 'track-9', sends: [{ busId: 'bus-1', level: 0.2, preFader: false }] });

        await typeLevel('Reverb', typed);

        expect(mocks.previewSend).toHaveBeenCalledExactlyOnceWith('track-9', 'bus-1', level, false);
        expect(mocks.executeAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setSend',
            payload: {
                trackId: 'track-9',
                busId: 'bus-1',
                level,
                expectedLevel: 0.2,
                expectedPreFader: false,
            },
        });
    });

    it.each(['loud', '', '12abc', '-6 volts'])('writes nothing for typed “%s”', async (typed) => {
        mocks.tracks = [makeBus({ id: 'bus-1', name: 'Reverb' })];
        renderInProject({ ...baseTrack, id: 'track-9', sends: [{ busId: 'bus-1', level: 0.2, preFader: false }] });

        await typeLevel('Reverb', typed);

        expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        expect(mocks.previewSend).not.toHaveBeenCalled();
        expect(mocks.executeAppAction).not.toHaveBeenCalled();
    });

    it('writes nothing when the typed box is entered as it opened, on a rounded reading', async () => {
        mocks.tracks = [makeBus({ id: 'bus-1', name: 'Reverb' })];
        renderInProject({ ...baseTrack, id: 'track-9', sends: [{ busId: 'bus-1', level: 0.2, preFader: false }] });

        fireEvent.doubleClick(sendSlider('Reverb'));
        // Stored 0.2 is -13.98 dB.
        const box = screen.getByDisplayValue('−14.0');
        await act(async () => {
            fireEvent.keyDown(box, { key: 'Enter' });
        });

        expect(mocks.previewSend).not.toHaveBeenCalled();
        expect(mocks.executeAppAction).not.toHaveBeenCalled();
    });

    it.each([
        { sends: [{ busId: 'bus-1', level: 0.2, preFader: false }], figure: '−14.0' },
        { sends: [], figure: 'Off' },
    ])('opens the typed box on $figure for a double click on the level, and writes nothing', ({ sends, figure }) => {
        mocks.tracks = [makeBus({ id: 'bus-1', name: 'Reverb' })];
        renderInProject({ ...baseTrack, id: 'track-9', sends });

        fireEvent.doubleClick(screen.getByText(figure));
        const box = screen.getByRole('textbox');
        expect(box).toHaveValue(figure);
        fireEvent.keyDown(box, { key: 'Escape' });

        expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        expect(screen.getByText(figure)).toBeInTheDocument();
        expect(mocks.previewSend).not.toHaveBeenCalled();
        expect(mocks.executeAppAction).not.toHaveBeenCalled();
    });

    it.each(['Reverb', '−6.0'])('opens the row’s menu for a right click on “%s”', (written) => {
        mocks.tracks = [makeBus({ id: 'bus-1', name: 'Reverb' })];
        render(<SendsSection track={{ ...baseTrack, sends: [{ busId: 'bus-1', level: 0.5, preFader: false }] }} />);

        fireEvent.contextMenu(screen.getByText(written));

        expect(screen.getByRole('menuitemcheckbox', { name: 'Pre-fader' })).toBeInTheDocument();
    });

    it('commits addSend when the track has no send to that bus yet', async () => {
        mocks.tracks = [makeBus({ id: 'bus-1', name: 'Reverb' })];
        renderInProject({ ...baseTrack, id: 'track-9' });

        await typeLevel('Reverb', '-21');

        expect(mocks.executeAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'addSend',
            payload: { trackId: 'track-9', busId: 'bus-1', level: dbToGain(-21) },
        });
    });

    it('removes the previewed send from the engine when the first send to a bus is refused', async () => {
        mocks.tracks = [makeBus({ id: 'bus-1', name: 'Reverb' })];
        mocks.executeAppAction.mockRejectedValueOnce(new Error('conflict'));
        renderInProject({ ...baseTrack, id: 'track-9' });

        await typeLevel('Reverb', '-21');

        expect(mocks.engineRemoveSend).toHaveBeenCalledWith('track-9', 'bus-1');
    });

    it('logs a rejected send-level commit, reverts to project truth, and still commits later changes', async () => {
        const restoreError = new Error('engine restore failed');
        const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
        let rejectFirst: (reason: Error) => void = () => undefined;
        mocks.tracks = [makeBus({ id: 'bus-1', name: 'Reverb' })];
        mocks.executeAppAction
            .mockImplementationOnce(
                () =>
                    new Promise<void>((_resolve, reject) => {
                        rejectFirst = reject;
                    })
            )
            .mockResolvedValueOnce(undefined);
        mocks.previewSend
            .mockImplementationOnce(() => undefined)
            .mockImplementationOnce(() => {
                throw restoreError;
            });

        try {
            renderInProject({
                ...baseTrack,
                id: 'track-9',
                sends: [{ busId: 'bus-1', level: 0.2, preFader: false }],
            });

            await typeLevel('Reverb', '-10');

            expect(sendSlider('Reverb')).toHaveAttribute(
                'aria-valuenow',
                String(Math.round(levelToSendPosition(dbToGain(-10))))
            );
            expect(screen.getByText('−10.0')).toBeInTheDocument();
            await vi.waitFor(() => {
                expect(mocks.executeAppAction).toHaveBeenCalledOnce();
            });

            await act(async () => {
                rejectFirst(new Error('conflict'));
            });

            await vi.waitFor(() => {
                const sendLevelErrors = errorSpy.mock.calls
                    .map(([arg]) => arg)
                    .filter((arg): arg is Error => arg instanceof Error && arg.message === 'Send level commit failed');
                expect(sendLevelErrors).toHaveLength(1);
                expect(sendLevelErrors[0]?.cause).toBe(restoreError);
                expect(sendSlider('Reverb')).toHaveAttribute(
                    'aria-valuenow',
                    String(Math.round(levelToSendPosition(0.2)))
                );
                expect(screen.getByText('−14.0')).toBeInTheDocument();
            });

            await typeLevel('Reverb', '-6');

            await vi.waitFor(() => {
                expect(mocks.executeAppAction).toHaveBeenCalledTimes(2);
            });
            expect(mocks.executeAppAction.mock.calls[1]![0]).toEqual({
                type: 'setSend',
                payload: {
                    trackId: 'track-9',
                    busId: 'bus-1',
                    level: dbToGain(-6),
                    expectedLevel: 0.2,
                    expectedPreFader: false,
                },
            });
        } finally {
            mocks.previewSend.mockReset();
            mocks.executeAppAction.mockReset();
            errorSpy.mockRestore();
        }
    });

    it.each(['metaKey', 'ctrlKey'])('resets the send to Off on a %s click, in one setSend', async (modifier) => {
        mocks.tracks = [makeBus({ id: 'bus-1', name: 'Reverb' })];
        renderInProject({ ...baseTrack, id: 'track-9', sends: [{ busId: 'bus-1', level: 0.2, preFader: false }] });
        const root = layOutSendBar('Reverb');

        await act(async () => {
            fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: 80, clientY: 13, [modifier]: true });
            fireEvent.pointerUp(root, { pointerId: 1 });
        });

        expect(mocks.executeAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setSend',
            payload: { trackId: 'track-9', busId: 'bus-1', level: 0, expectedLevel: 0.2, expectedPreFader: false },
        });
    });

    it.each([
        { press: 'a secondary click', platform: 'Win32', init: { button: 2 } },
        { press: 'a Ctrl click on a Mac', platform: 'MacIntel', init: { button: 0, ctrlKey: true } },
    ])('opens the menu on $press and changes no level', async ({ platform, init }) => {
        vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue(platform);
        mocks.tracks = [makeBus({ id: 'bus-1', name: 'Reverb' })];
        renderInProject({ ...baseTrack, id: 'track-9', sends: [{ busId: 'bus-1', level: 0.2, preFader: false }] });
        const root = layOutSendBar('Reverb');

        await act(async () => {
            fireEvent.pointerDown(root, { pointerId: 1, clientX: 80, clientY: 13, ...init });
            fireEvent.contextMenu(root, { clientX: 80, clientY: 13 });
            fireEvent.pointerMove(root, { pointerId: 1, clientX: 90, clientY: 13 });
            fireEvent.pointerUp(root, { pointerId: 1 });
        });

        expect(screen.getByRole('menuitemcheckbox', { name: 'Pre-fader' })).toBeInTheDocument();
        expect(mocks.previewSend).not.toHaveBeenCalled();
        expect(mocks.executeAppAction).not.toHaveBeenCalled();
    });

    it.each([
        { opener: 'Shift+F10', preFader: false, key: { key: 'F10', shiftKey: true } },
        { opener: 'the context menu key', preFader: true, key: { key: 'ContextMenu' } },
    ])('toggles Pre-fader from the menu $opener opens, in one setSend', async ({ preFader, key }) => {
        const stripClick = vi.fn();
        mocks.tracks = [makeBus({ id: 'bus-1', name: 'Reverb' })];
        const track: Track = { ...baseTrack, id: 'track-9', sends: [{ busId: 'bus-1', level: 0.5, preFader }] };
        render(
            <div onClick={stripClick}>
                <SendsSection track={track} />
            </div>
        );
        const slider = sendSlider('Reverb');
        slider.focus();

        fireEvent.keyDown(slider, key);
        const entry = screen.getByRole('menuitemcheckbox', { name: 'Pre-fader' });
        expect(entry).toHaveAttribute('aria-checked', String(preFader));
        expect(entry).toHaveFocus();
        await act(async () => {
            fireEvent.click(entry);
        });

        expect(mocks.executeAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setSend',
            payload: {
                trackId: 'track-9',
                busId: 'bus-1',
                level: 0.5,
                preFader: !preFader,
                expectedLevel: 0.5,
                expectedPreFader: preFader,
            },
        });
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(slider).toHaveFocus();
        expect(stripClick).not.toHaveBeenCalled();
    });

    it('gives the send the focus on a right click, and the menu hands it back', () => {
        mocks.tracks = [makeBus({ id: 'bus-1', name: 'Reverb' })];
        render(<SendsSection track={{ ...baseTrack, sends: [{ busId: 'bus-1', level: 0.5, preFader: false }] }} />);

        fireEvent.contextMenu(sendSlider('Reverb'));
        fireEvent.keyDown(screen.getByRole('menuitemcheckbox', { name: 'Pre-fader' }), { key: 'Escape' });

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(sendSlider('Reverb')).toHaveFocus();
    });

    it('opens no menu for a bus the track does not send to, and keeps the strip’s menu shut', () => {
        const strip = vi.fn();
        mocks.tracks = [makeBus({ id: 'bus-1', name: 'Reverb' })];
        render(
            <div onContextMenu={strip} onKeyDown={strip}>
                <SendsSection track={baseTrack} />
            </div>
        );

        const pointerAllowed = fireEvent.contextMenu(sendSlider('Reverb'));
        const keyAllowed = fireEvent.keyDown(sendSlider('Reverb'), { key: 'F10', shiftKey: true });

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect([pointerAllowed, keyAllowed]).toEqual([false, false]);
        expect(strip).not.toHaveBeenCalled();
    });

    it('leaves a right click in the typed box to the browser', () => {
        const strip = vi.fn();
        mocks.tracks = [makeBus({ id: 'bus-1', name: 'Reverb' })];
        render(
            <div onContextMenu={strip}>
                <SendsSection track={{ ...baseTrack, sends: [{ busId: 'bus-1', level: 0.5, preFader: false }] }} />
            </div>
        );
        fireEvent.doubleClick(sendSlider('Reverb'));

        const allowed = fireEvent.contextMenu(screen.getByRole('textbox'));

        expect(allowed).toBe(true);
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(strip).not.toHaveBeenCalled();
    });

    it('settles a pointer drag the browser cancels as one commit at the level it was left', async () => {
        mocks.tracks = [makeBus({ id: 'bus-1', name: 'Reverb' })];
        renderInProject({ ...baseTrack, id: 'track-9', sends: [{ busId: 'bus-1', level: 0.2, preFader: false }] });
        const root = screen.getByRole('slider', { name: 'Send to Reverb' }).closest('[data-slot="slider"]');
        if (!(root instanceof HTMLElement)) {
            throw new TypeError('Missing Slider root');
        }
        // jsdom has no pointer capture; hold it as a browser does, so a cancel
        // releases it and Radix sees the later pointerup without capture.
        let captured = false;
        Object.defineProperties(root, {
            setPointerCapture: { configurable: true, value: () => (captured = true) },
            releasePointerCapture: { configurable: true, value: () => (captured = false) },
            hasPointerCapture: { configurable: true, value: () => captured },
        });
        vi.spyOn(root, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 20));

        fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: 40, clientY: 10 });
        fireEvent.pointerMove(root, { pointerId: 1, clientX: 50, clientY: 10 });
        expect(mocks.previewSend).toHaveBeenCalled();
        expect(mocks.executeAppAction).not.toHaveBeenCalled();
        await act(async () => {
            fireEvent.pointerCancel(root, { pointerId: 1 });
            captured = false;
            fireEvent.lostPointerCapture(root, { pointerId: 1 });
            // A pointerup the slider still sees afterwards must not commit the gesture twice.
            fireEvent.pointerUp(root, { pointerId: 1 });
        });

        expect(mocks.executeAppAction).toHaveBeenCalledOnce();
        const action = mocks.executeAppAction.mock.calls[0]![0];
        expect(action).toMatchObject({ type: 'setSend', payload: { trackId: 'track-9', expectedLevel: 0.2 } });
        expect(action.payload.level).toBeCloseTo(mocks.previewSend.mock.lastCall![2], 6);
    });

    it('settles a drag on the track it began on when the strip switches track mid-drag', async () => {
        mocks.tracks = [makeBus({ id: 'bus-1', name: 'Reverb' })];
        const view = renderInProject({
            ...baseTrack,
            id: 'track-9',
            sends: [{ busId: 'bus-1', level: 0.2, preFader: false }],
        });
        const root = screen.getByRole('slider', { name: 'Send to Reverb' }).closest('[data-slot="slider"]');
        if (!(root instanceof HTMLElement)) {
            throw new TypeError('Missing Slider root');
        }
        Object.defineProperties(root, {
            setPointerCapture: { configurable: true, value: vi.fn() },
            hasPointerCapture: { configurable: true, value: () => true },
        });
        vi.spyOn(root, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 20));

        fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: 40, clientY: 10 });
        const previewedLevel = mocks.previewSend.mock.lastCall![2];
        await act(async () => {
            view.rerender(
                <SendsSection
                    track={{ ...baseTrack, id: 'track-10', sends: [{ busId: 'bus-1', level: 0.5, preFader: false }] }}
                />
            );
        });

        expect(mocks.executeAppAction).toHaveBeenCalledOnce();
        const action = mocks.executeAppAction.mock.calls[0]![0];
        expect(action).toMatchObject({ type: 'setSend', payload: { trackId: 'track-9', expectedLevel: 0.2 } });
        expect(action.payload.level).toBeCloseTo(previewedLevel, 6);
        // The next track shows its own level, not the one left on the last.
        expect(screen.getByRole('slider', { name: 'Send to Reverb' })).toHaveAttribute(
            'aria-valuenow',
            String(Math.round(levelToSendPosition(0.5)))
        );
    });

    it('writes nothing for a drag that comes back to the level it started on, and then follows the project', async () => {
        mocks.tracks = [makeBus({ id: 'bus-1', name: 'Reverb' })];
        // A level on the slider's own grid, so coming back to its position is coming back to it exactly.
        const startLevel = sendPositionToLevel(77);
        const track: Track = {
            ...baseTrack,
            id: 'track-9',
            sends: [{ busId: 'bus-1', level: startLevel, preFader: false }],
        };
        const view = renderInProject(track);
        const root = layOutSendBar('Reverb');

        fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: 40, clientY: 10 });
        fireEvent.pointerMove(root, { pointerId: 1, clientX: 77, clientY: 10 });
        expect(mocks.previewSend.mock.lastCall![2]).toBe(startLevel);
        await act(async () => {
            fireEvent.pointerUp(root, { pointerId: 1 });
            fireEvent.lostPointerCapture(root, { pointerId: 1 });
        });
        expect(mocks.executeAppAction).not.toHaveBeenCalled();

        // Undo or automation moves the send afterwards: the row shows it, not the level it was left on.
        await act(async () => {
            view.rerender(
                <SendsSection track={{ ...track, sends: [{ busId: 'bus-1', level: 0.5, preFader: false }] }} />
            );
        });
        expect(screen.getByRole('slider', { name: 'Send to Reverb' })).toHaveAttribute(
            'aria-valuenow',
            String(Math.round(levelToSendPosition(0.5)))
        );
    });

    it('commits a keyboard step on the send slider as one setSend at the stepped level', async () => {
        mocks.tracks = [makeBus({ id: 'bus-1', name: 'Reverb' })];
        renderInProject({ ...baseTrack, id: 'track-9', sends: [{ busId: 'bus-1', level: 0.2, preFader: false }] });
        const thumb = screen.getByRole('slider', { name: 'Send to Reverb' });

        await act(async () => {
            fireEvent.keyDown(thumb, { key: 'ArrowRight' });
        });

        expect(mocks.executeAppAction).toHaveBeenCalledOnce();
        const action = mocks.executeAppAction.mock.calls[0]![0];
        expect(action).toMatchObject({ type: 'setSend', payload: { trackId: 'track-9', expectedLevel: 0.2 } });
        expect(action.payload.level).toBeCloseTo(mocks.previewSend.mock.lastCall![2], 6);
    });

    it('commits a second keyboard step taken before the first lands, guarded on the level the first wrote', async () => {
        mocks.tracks = [makeBus({ id: 'bus-1', name: 'Reverb' })];
        const track: Track = { ...baseTrack, id: 'track-9', sends: [{ busId: 'bus-1', level: 0.2, preFader: false }] };
        renderInProject(track);
        let landFirst: () => void = () => undefined;
        mocks.executeAppAction.mockImplementationOnce(
            (action: { payload: { level: number } }) =>
                new Promise<void>((resolve) => {
                    landFirst = () => {
                        trackStore.set({
                            tracks: [
                                { ...track, sends: [{ busId: 'bus-1', level: action.payload.level, preFader: false }] },
                                ...mocks.tracks,
                            ],
                            selectedTrackId: null,
                            ghostClips: [],
                        });
                        resolve();
                    };
                })
        );
        let landSecond: () => void = () => undefined;
        mocks.executeAppAction.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    landSecond = resolve;
                })
        );
        const thumb = screen.getByRole('slider', { name: 'Send to Reverb' });

        await act(async () => {
            fireEvent.keyDown(thumb, { key: 'ArrowRight' });
        });
        await act(async () => {
            fireEvent.keyDown(thumb, { key: 'ArrowRight' });
        });
        expect(mocks.executeAppAction).toHaveBeenCalledOnce();
        await act(async () => {
            landFirst();
        });

        expect(mocks.executeAppAction).toHaveBeenCalledTimes(2);
        const [first, second] = mocks.executeAppAction.mock.calls.map(([action]) => action);
        expect(second).toMatchObject({ type: 'setSend', payload: { expectedLevel: first.payload.level } });
        expect(second.payload.level).toBeGreaterThan(first.payload.level);
        // The first step settling leaves the slider on the step still landing.
        expect(thumb).toHaveAttribute('aria-valuenow', String(Math.round(levelToSendPosition(second.payload.level))));
        await act(async () => {
            landSecond();
        });
    });

    it('offers neither the track itself nor a bus that would close a routing loop', () => {
        const edited = makeBus({ id: 'bus-self', name: 'Self' });
        mocks.tracks = [
            edited,
            makeBus({ id: 'bus-ok', name: 'Fine' }),
            // Routes its output into the edited track, so a send there is a cycle.
            makeBus({ id: 'bus-loop', name: 'Loop', outputId: 'bus-self' }),
        ];

        render(<SendsSection track={edited} />);

        expect(screen.getByRole('slider', { name: 'Send to Fine' })).toBeInTheDocument();
        expect(screen.queryByRole('slider', { name: 'Send to Self' })).not.toBeInTheDocument();
        expect(screen.queryByRole('slider', { name: 'Send to Loop' })).not.toBeInTheDocument();
    });

    it('keeps listing a bus the track already sends to so the send can be lowered', () => {
        const edited = makeBus({
            id: 'bus-self',
            name: 'Self',
            sends: [{ busId: 'bus-loop', level: 0.5, preFader: false }],
        });
        mocks.tracks = [edited, makeBus({ id: 'bus-loop', name: 'Loop', outputId: 'bus-self' })];

        render(<SendsSection track={edited} />);

        expect(screen.getByRole('slider', { name: 'Send to Loop' })).toBeInTheDocument();
    });
});
