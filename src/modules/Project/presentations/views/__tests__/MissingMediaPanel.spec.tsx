import { type ComponentProps } from 'react';

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { readRelinkAudioSourceEligibility, revealClip } from '#/modules/Arrangement/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    defaultMissingMediaStoreState,
    type MissingMediaItem,
    missingMediaStore,
} from '../../../stores/missingMediaStore';
import { locateMissingMedia } from '../../../useCases/locateMissingMedia';
import { MissingMediaPanel } from '../MissingMediaPanel';

vi.mock('#/modules/Arrangement/useCases', () => ({
    revealClip: vi.fn(),
    readRelinkAudioSourceEligibility: vi.fn(() => 'eligible'),
}));
vi.mock('../../../useCases/locateMissingMedia', () => ({ locateMissingMedia: vi.fn() }));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));
// The popover's offset does not reach the DOM, so the drawn panel carries it.
vi.mock('#/components/ui/popover', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/components/ui/popover')>();
    const PopoverContent = (props: ComponentProps<typeof actual.PopoverContent>) => (
        <actual.PopoverContent data-asked-offset={props.sideOffset} {...props} />
    );

    return { ...actual, PopoverContent };
});

function clipItem(overrides: Partial<Exclude<MissingMediaItem, { kind: 'loopStationSlot' }>> = {}): MissingMediaItem {
    return {
        bufferId: 'buf-gone',
        clipId: 'clip-1',
        kind: 'clip',
        label: 'Lost Guitar',
        trackId: 'track-1',
        trackName: 'Guitars',
        ...overrides,
    };
}

describe('MissingMediaPanel', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        missingMediaStore.set(defaultMissingMediaStoreState);
    });

    afterEach(() => {
        cleanup();
        missingMediaStore.set(defaultMissingMediaStoreState);
        trackStore.set(defaultTrackState);
        vi.mocked(readRelinkAudioSourceEligibility).mockImplementation(() => 'eligible');
    });

    it('lists missing Loop Station slots without offering clip repair controls', () => {
        missingMediaStore.set({
            items: [
                {
                    kind: 'loopStationSlot',
                    slotId: 'slot-3',
                    bufferId: 'loop-gone',
                    label: 'Loop Station slot 3',
                    trackId: 'track-1',
                    trackName: 'Guitars',
                },
            ],
        });
        render(<MissingMediaPanel />);
        fireEvent.click(screen.getByRole('button'));
        expect(screen.getByRole('listitem').textContent).toContain('Loop Station slot 3');
        expect(screen.getByRole('listitem').textContent).toContain('Guitars');
        expect(screen.getByRole('listitem').textContent).toContain('cannot be relinked here');
        expect(screen.queryByRole('button', { name: 'Locate…' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Reveal clip' })).toBeNull();
    });

    it('renders nothing when the load resolved every referenced buffer', () => {
        missingMediaStore.set({ items: [] });

        const { container } = render(<MissingMediaPanel />);

        expect(container).toBeEmptyDOMElement();
        expect(screen.queryByRole('button')).toBeNull();
    });

    it('surfaces a singular count when one reference is unresolved', () => {
        missingMediaStore.set({ items: [clipItem()] });

        render(<MissingMediaPanel />);

        expect(screen.getByRole('button').textContent).toBe('1 file missing');
    });

    it('pluralises the count across multiple unresolved references', () => {
        missingMediaStore.set({
            items: [
                clipItem(),
                clipItem({
                    bufferId: 'freeze-gone',
                    clipId: undefined,
                    kind: 'frozenTrack',
                    label: 'Frozen track Pad',
                }),
            ],
        });

        render(<MissingMediaPanel />);

        expect(screen.getByRole('button').textContent).toBe('2 files missing');
    });

    it('keeps the detail list closed until the count is activated', () => {
        missingMediaStore.set({ items: [clipItem()] });

        render(<MissingMediaPanel />);

        expect(screen.queryByRole('dialog')).toBeNull();
        expect(screen.getByRole('button').getAttribute('aria-expanded')).toBe('false');
    });

    it('opens 4px under the project bar, which its 26px key stops 6px short of', () => {
        missingMediaStore.set({ items: [clipItem()] });
        render(<MissingMediaPanel />);

        fireEvent.click(screen.getByRole('button'));

        expect(screen.getByRole('dialog', { name: 'Missing media' })).toHaveAttribute('data-asked-offset', '10');
    });

    it('lists each unresolved reference with its track and its repair route', () => {
        missingMediaStore.set({
            items: [
                clipItem(),
                {
                    bufferId: 'freeze-gone',
                    kind: 'frozenTrack',
                    label: 'Frozen track Pad',
                    trackId: 'track-2',
                    trackName: 'Pad',
                },
            ],
        });

        render(<MissingMediaPanel />);
        fireEvent.click(screen.getByRole('button'));

        const rows = screen.getAllByRole('listitem');
        expect(rows).toHaveLength(2);
        expect(rows[0]?.textContent).toContain('Drop a replacement file on its waveform in the Editor to relink it');
        expect(screen.getByRole('dialog', { name: 'Missing media' })).toHaveTextContent(
            'Playback is silent where this audio is used.'
        );
        expect(screen.queryByRole('heading')).toBeNull();
        expect(rows[1]?.textContent).toBe('Frozen track PadPadUnfreeze the track to re-render its audio');
        expect(screen.getByRole('button', { name: 'Locate…' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Reveal clip' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: '2 files missing — show details' })).toHaveAttribute(
            'aria-expanded',
            'true'
        );
    });

    it('lets a long file name and track name wrap instead of cutting them off', () => {
        const label = 'Lead_Vocal_comp_from_the_second_tracking_session_take_07.wav';
        const trackName = 'Lead vocal doubles, second verse and final chorus';
        missingMediaStore.set({ items: [clipItem({ label, trackName })] });
        render(<MissingMediaPanel />);
        fireEvent.click(screen.getByRole('button', { name: /1 file missing/ }));

        // Nothing is laid out here, so the classes that decide wrapping are what can be read.
        expect(screen.getByText(label)).toHaveClass('break-words');
        expect(screen.getByText(label)).not.toHaveClass('truncate');
        expect(screen.getByText(trackName)).toHaveClass('break-words');
        expect(screen.getByText(trackName)).not.toHaveClass('truncate');
    });

    it('locates a missing source through the recovery use case', async () => {
        vi.mocked(locateMissingMedia).mockResolvedValue();
        missingMediaStore.set({ items: [clipItem()] });
        render(<MissingMediaPanel />);
        fireEvent.click(screen.getByRole('button', { name: /1 file missing/ }));

        fireEvent.click(screen.getByRole('button', { name: 'Locate…' }));

        expect(locateMissingMedia).toHaveBeenCalledExactlyOnceWith({
            sourceBufferId: 'buf-gone',
            label: 'Lost Guitar',
        });
        expect(await screen.findByRole('button', { name: 'Locate…' })).toBeEnabled();
    });

    it('reports unexpected relink failure, retains the missing row and releases the busy control', async () => {
        const locating = Promise.withResolvers<void>();
        vi.mocked(locateMissingMedia).mockReturnValueOnce(locating.promise);
        const item = clipItem();
        missingMediaStore.set({ items: [item] });
        render(<MissingMediaPanel />);
        fireEvent.click(screen.getByRole('button', { name: /1 file missing/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Locate…' }));
        expect(screen.getByRole('button', { name: 'Locating…' })).toHaveAttribute('aria-disabled', 'true');
        fireEvent.click(screen.getByRole('button', { name: 'Locating…' }));
        expect(locateMissingMedia).toHaveBeenCalledTimes(1);
        await act(async () => locating.reject(new Error('Source publication failed')));

        await waitFor(() =>
            expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
                'Could not finish relinking missing media. Unresolved files remain listed.',
                'error'
            )
        );
        expect(screen.getByRole('button', { name: 'Locate…' })).toBeEnabled();
        expect(screen.getByRole('button', { name: 'Locate…' })).toHaveAttribute('aria-disabled', 'false');
        expect(screen.getByText('Lost Guitar')).toBeInTheDocument();
        expect(missingMediaStore.value?.items).toEqual([item]);
    });

    // A cancelled file picker resolves the use case with nothing changed.
    it.each(['cancelled', 'failed'])('keeps focus on the Locate key when relinking is %s', async (outcome) => {
        const locating = Promise.withResolvers<void>();
        vi.mocked(locateMissingMedia).mockReturnValueOnce(locating.promise);
        missingMediaStore.set({
            items: [clipItem(), clipItem({ bufferId: 'other-gone', clipId: 'clip-2', label: 'Other' })],
        });
        render(<MissingMediaPanel />);
        fireEvent.click(screen.getByRole('button', { name: /2 files missing/ }));
        const [key, otherKey] = screen.getAllByRole('button', { name: 'Locate…' });
        key!.focus();
        fireEvent.click(key!);

        // A browser drops the focus of a button that becomes `disabled`; this environment does not.
        expect(key).not.toBeDisabled();
        expect(key).toHaveAttribute('aria-disabled', 'true');
        expect(otherKey).toBeDisabled();

        await act(async () => {
            if (outcome === 'failed') {
                locating.reject(new Error('Source publication failed'));
                return;
            }
            locating.resolve();
        });

        await waitFor(() => expect(key).toHaveTextContent('Locate…'));
        expect(key).toHaveAttribute('aria-disabled', 'false');
        expect(key).toHaveFocus();
    });

    it('moves focus to the workspace landmark when the last file is relinked and the panel goes', async () => {
        vi.mocked(locateMissingMedia).mockImplementationOnce(async () => {
            missingMediaStore.set({ items: [] });
        });
        missingMediaStore.set({ items: [clipItem()] });
        render(
            <>
                <div data-focus-landmark="" data-testid="workspace" tabIndex={-1} />
                <MissingMediaPanel />
            </>
        );
        fireEvent.click(screen.getByRole('button', { name: /1 file missing/ }));
        const key = screen.getByRole('button', { name: 'Locate…' });
        key.focus();
        fireEvent.click(key);

        await waitFor(() => expect(screen.getByTestId('workspace')).toHaveFocus());
        expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('keeps focus in the panel when a relinked row leaves and others remain', async () => {
        const remaining = clipItem({ bufferId: 'other-gone', clipId: 'clip-2', label: 'Other' });
        vi.mocked(locateMissingMedia).mockImplementationOnce(async () => {
            missingMediaStore.set({ items: [remaining] });
        });
        missingMediaStore.set({ items: [clipItem(), remaining] });
        render(<MissingMediaPanel />);
        fireEvent.click(screen.getByRole('button', { name: /2 files missing/ }));
        const [key] = screen.getAllByRole('button', { name: 'Locate…' });
        key!.focus();
        fireEvent.click(key!);

        await waitFor(() => expect(screen.getByRole('dialog', { name: 'Missing media' })).toHaveFocus());
    });

    it('keeps focus in the panel when the relinked key goes before its row does', async () => {
        const tracksBeforeRelink = trackStore.value;
        vi.mocked(readRelinkAudioSourceEligibility).mockImplementation((bufferId, state) =>
            bufferId === 'buf-gone' && state !== tracksBeforeRelink ? 'missing' : 'eligible'
        );
        // The relink writes the tracks, then asks about other files while every row is still listed.
        const asking = Promise.withResolvers<void>();
        vi.mocked(locateMissingMedia).mockImplementationOnce(async () => {
            trackStore.set({ ...defaultTrackState, tracks: [] });
            await asking.promise;
        });
        missingMediaStore.set({
            items: [clipItem(), clipItem({ bufferId: 'other-gone', clipId: 'clip-2', label: 'Other' })],
        });
        render(<MissingMediaPanel />);
        fireEvent.click(screen.getByRole('button', { name: /2 files missing/ }));
        const [key] = screen.getAllByRole('button', { name: 'Locate…' });
        key!.focus();
        fireEvent.click(key!);

        await waitFor(() => expect(key).not.toBeInTheDocument());
        expect(screen.getAllByRole('listitem')).toHaveLength(2);
        expect(screen.getByRole('dialog', { name: 'Missing media' })).toHaveFocus();
        await act(async () => asking.resolve());
    });

    it('leaves focus on a key in the panel when the tracks change for another reason', () => {
        missingMediaStore.set({ items: [clipItem()] });
        render(<MissingMediaPanel />);
        fireEvent.click(screen.getByRole('button', { name: /1 file missing/ }));
        const reveal = screen.getByRole('button', { name: 'Reveal clip' });
        reveal.focus();

        act(() => {
            trackStore.set({ ...defaultTrackState, tracks: [] });
        });

        expect(reveal).toHaveFocus();
    });

    it('does not add failure feedback when Locate resolves with its own committed warning', async () => {
        vi.mocked(locateMissingMedia).mockImplementationOnce(async () => {
            notifyUser('Relink committed with a history warning', 'warning');
        });
        missingMediaStore.set({ items: [clipItem()] });
        render(<MissingMediaPanel />);
        fireEvent.click(screen.getByRole('button', { name: /1 file missing/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Locate…' }));
        expect(await screen.findByRole('button', { name: 'Locate…' })).toBeEnabled();
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith('Relink committed with a history warning', 'warning');
    });

    it('reveals the exact clip reference without a file-level duplicate action', () => {
        missingMediaStore.set({
            items: [
                clipItem({ clipId: 'clip-left', label: 'Take (a)' }),
                clipItem({ clipId: 'clip-right', label: 'Take (b)' }),
            ],
        });
        render(<MissingMediaPanel />);
        fireEvent.click(screen.getByRole('button', { name: /1 file missing/ }));

        expect(screen.getAllByRole('button', { name: 'Locate…' })).toHaveLength(1);
        const revealButtons = screen.getAllByRole('button', { name: 'Reveal clip' });
        expect(revealButtons).toHaveLength(2);
        fireEvent.click(revealButtons[1]!);

        expect(revealClip).toHaveBeenCalledExactlyOnceWith('clip-right');
    });

    it('keeps frozen-track recovery out of the ordinary relink and reveal actions', () => {
        missingMediaStore.set({
            items: [
                clipItem({
                    bufferId: 'freeze-gone',
                    clipId: undefined,
                    kind: 'frozenTrack',
                    label: 'Frozen track Pad',
                }),
            ],
        });
        render(<MissingMediaPanel />);
        fireEvent.click(screen.getByRole('button', { name: /1 file missing/ }));

        expect(screen.queryByRole('button', { name: 'Locate…' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Reveal clip' })).toBeNull();
        expect(screen.getByText('Unfreeze the track to re-render its audio')).toBeInTheDocument();
    });

    it('counts files rather than references when a split clip shares one buffer', () => {
        // `splitClip` spreads the source clip into both halves, so two clips sit
        // on one track sharing `audioBufferId` — one file the user has to find,
        // not two.
        missingMediaStore.set({
            items: [
                clipItem({ clipId: 'clip-left', label: 'Take (a)' }),
                clipItem({ clipId: 'clip-right', label: 'Take (b)' }),
            ],
        });

        render(<MissingMediaPanel />);

        expect(screen.getByRole('button').textContent).toBe('1 file missing');
        fireEvent.click(screen.getByRole('button'));
        expect(screen.getAllByRole('listitem')).toHaveLength(2);
        expect(screen.getByText(/Used by 2 clips and tracks/).textContent).toBe(
            'Used by 2 clips and tracks — relinking a file repairs every place it is used.'
        );
    });

    it('omits the reference note when every row is its own file', () => {
        missingMediaStore.set({
            items: [clipItem(), clipItem({ bufferId: 'other-gone', clipId: 'clip-2', label: 'Other' })],
        });

        render(<MissingMediaPanel />);

        expect(screen.getByRole('button').textContent).toBe('2 files missing');
        fireEvent.click(screen.getByRole('button'));
        expect(screen.queryByText(/Used by/)).toBeNull();
    });

    it('keeps the full sentence on the key, as its words and as its title', () => {
        missingMediaStore.set({ items: [clipItem()] });

        render(<MissingMediaPanel />);

        const key = screen.getByRole('button', { name: '1 file missing — show details' });
        expect(key).toHaveAttribute('title', '1 file missing');
        expect(key).toHaveTextContent('1 file missing');
    });

    it('gives split clips distinct react keys', () => {
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        missingMediaStore.set({
            items: [
                clipItem({ clipId: 'clip-left', label: 'Take (a)' }),
                clipItem({ clipId: 'clip-right', label: 'Take (b)' }),
            ],
        });

        render(<MissingMediaPanel />);
        fireEvent.click(screen.getByRole('button'));

        const duplicateKeyWarnings = consoleError.mock.calls.filter((call) =>
            call.some((arg) => typeof arg === 'string' && arg.includes('same key'))
        );
        expect(duplicateKeyWarnings).toEqual([]);
        consoleError.mockRestore();
    });

    it('portals its panel to document body outside the trigger container', () => {
        missingMediaStore.set({ items: [clipItem()] });
        const { container } = render(<MissingMediaPanel />);
        const trigger = screen.getByRole('button');

        fireEvent.click(trigger);

        const panel = screen.getByRole('dialog', { name: 'Missing media' });
        expect(panel).toBeInTheDocument();
        expect(container.contains(panel)).toBe(false);
        expect(document.body.contains(panel)).toBe(true);
    });

    it('closes the detail list and consumes Escape', () => {
        missingMediaStore.set({ items: [clipItem()] });

        render(<MissingMediaPanel />);
        fireEvent.click(screen.getByRole('button'));
        const dialog = screen.getByRole('dialog');
        const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });

        act(() => {
            dialog.dispatchEvent(escape);
        });

        expect(screen.queryByRole('dialog')).toBeNull();
        expect(escape.defaultPrevented).toBe(true);
    });

    it('drops the surface when a later clean load clears the record', () => {
        missingMediaStore.set({ items: [clipItem()] });
        const { container } = render(<MissingMediaPanel />);
        expect(screen.getByRole('button').textContent).toBe('1 file missing');

        act(() => {
            missingMediaStore.set({ items: [] });
        });

        expect(container).toBeEmptyDOMElement();
    });
});
