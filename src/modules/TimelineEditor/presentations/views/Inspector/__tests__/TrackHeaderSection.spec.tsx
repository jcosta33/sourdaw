import { screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { TRACK_COLOR_SWATCHES } from '#/components/daw/colorPresets';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { renderWithOpenRows as render } from '../../../../__tests__/foldRows';
import { TrackColorSection } from '../TrackColorSection';
import { TrackFreezeSection } from '../TrackFreezeSection';
import { TrackHeaderSection as TrackTitleRow } from '../TrackHeaderSection';

import type { Track } from '../../../../models/TrackViewTypes';

// Mock external dependencies
vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
}));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/useCases')>();
    return {
        ...actual,
        setTrackNotes: vi.fn(),
        setTrackPan: vi.fn(),
        setTrackGain: vi.fn(),
    };
});

vi.mock('#/components/daw/DawCompactInput', () => ({
    DawCompactInput: ({
        value,
        onChange,
        onBlur,
        onKeyDown,
        autoFocus,
        className,
        'aria-label': ariaLabel,
    }: {
        value: string;
        onChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
        onBlur?: () => void;
        onKeyDown?: (e: React.KeyboardEvent) => void;
        autoFocus?: boolean;
        className?: string;
        'aria-label'?: string;
    }) => (
        <input
            data-testid="compact-input"
            className={className}
            value={value}
            onChange={onChange}
            onBlur={onBlur}
            onKeyDown={onKeyDown}
            autoFocus={autoFocus}
            aria-label={ariaLabel}
        />
    ),
}));

vi.mock('#/components/ui/button', () => ({
    Button: ({
        children,
        onClick,
        variant,
        'aria-pressed': ariaPressed,
        'aria-label': ariaLabel,
        title,
        ...props
    }: React.ComponentProps<'button'> & { variant?: string }) => (
        <button
            type="button"
            data-testid="button"
            data-variant={variant}
            data-pressed={ariaPressed}
            aria-pressed={ariaPressed}
            aria-label={ariaLabel}
            title={title}
            onClick={onClick}
            {...props}
        >
            {children}
        </button>
    ),
}));

// The title row with the two rows that hold the freeze key and the colours.
const TrackHeaderSection = ({ track }: { track: Track }) => (
    <>
        <TrackTitleRow track={track} />
        <TrackFreezeSection track={track} />
        <TrackColorSection track={track} />
    </>
);

describe('TrackHeaderSection', () => {
    const [firstSwatch, secondSwatch] = TRACK_COLOR_SWATCHES;
    if (!firstSwatch || !secondSwatch) {
        throw new Error('expected at least two track color swatches');
    }

    const mockTrack: Track = {
        id: 'track-1',
        name: 'Test Track',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: firstSwatch.value,
        clips: [],
        devices: [],
        sends: [],
        midiFx: [],
        frozen: false,
        freezeState: { status: 'unfrozen' as const },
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

    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('titles the master track with no rename, freeze or colour control', () => {
        const masterTrack = { ...mockTrack, name: 'Master', kind: 'master' as const };
        render(<TrackHeaderSection track={masterTrack} />);
        expect(screen.getByRole('heading', { name: 'Master' })).toBeInTheDocument();
        expect(screen.queryByRole('button')).not.toBeInTheDocument();
    });

    it('leaves the master strip neutral whatever colour its track stores', () => {
        render(<TrackHeaderSection track={{ ...mockTrack, name: 'Master', kind: 'master' }} />);
        const strip = screen.getByRole('heading').previousElementSibling;
        expect(strip).toHaveClass('track-row-strip');
        expect(strip?.getAttribute('style')).toBeNull();
    });

    it('gives the title button and the rename field the same type and sides', () => {
        render(<TrackHeaderSection track={mockTrack} />);
        const button = screen.getByRole('button', { name: 'Rename track: Test Track' });
        expect(button).toHaveClass('-mx-1', 'px-1', 'text-base', 'leading-5');

        fireEvent.click(button);
        const field = screen.getByRole('textbox', { name: 'Track name for Test Track' });
        expect(field).toHaveClass('-mx-1', 'px-1', 'text-base', 'leading-5', 'block', 'h-6', '-my-0.5', 'py-0');
    });

    it.each(['audio', 'midi'] as const)('gives a %s track a Freeze row holding the freeze key', (kind) => {
        render(<TrackHeaderSection track={{ ...mockTrack, kind }} />);
        const row = screen.getByRole('button', { name: 'Freeze Live' });
        const content = document.getElementById(row.getAttribute('aria-controls') ?? '');

        expect(content).toContainElement(screen.getByRole('button', { name: 'Freeze' }));
        expect(screen.getAllByLabelText(/Set color/i)).toHaveLength(TRACK_COLOR_SWATCHES.length);
    });

    it.each(['folder', 'vca', 'bus'] as const)('gives a %s track colours and no Freeze row', (kind) => {
        render(<TrackHeaderSection track={{ ...mockTrack, kind }} />);

        expect(screen.queryByRole('button', { name: /Freeze/ })).not.toBeInTheDocument();
        expect(screen.getAllByLabelText(/Set color/i)).toHaveLength(TRACK_COLOR_SWATCHES.length);
    });

    it.each(['frozen', 'stale'] as const)('unfreezes a legacy %s bus', (status) => {
        const bus = { ...mockTrack, kind: 'bus' as const, frozen: true, freezeState: { status } };
        render(<TrackHeaderSection track={bus} />);
        fireEvent.click(screen.getByRole('button', { name: 'Unfreeze' }));
        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'unfreezeTrack',
            payload: { trackId: 'track-1' },
        });
    });

    it('keeps the freeze progress and its cancel in the Freeze row while rendering', () => {
        const freezingTrack = {
            ...mockTrack,
            freezeState: { status: 'freezing' as const, renderProgress: 0.4 },
        };
        render(<TrackHeaderSection track={freezingTrack} />);
        const row = screen.getByRole('button', { name: 'Freeze 40%' });
        const content = document.getElementById(row.getAttribute('aria-controls') ?? '');

        expect(content).toContainElement(screen.getByRole('button', { name: 'Cancel' }));
        expect(content).toHaveTextContent('40%');
    });

    it('should render without crashing', () => {
        render(<TrackHeaderSection track={mockTrack} />);
        expect(screen.getByRole('heading', { name: 'Test Track' })).toBeInTheDocument();
    });

    it('should display track name', () => {
        render(<TrackHeaderSection track={mockTrack} />);
        expect(screen.getByText('Test Track')).toBeInTheDocument();
    });

    it('should enter edit mode when name is clicked', () => {
        render(<TrackHeaderSection track={mockTrack} />);
        const nameButton = screen.getByText('Test Track');
        fireEvent.click(nameButton);
        expect(screen.getByTestId('compact-input')).toBeInTheDocument();
    });

    it('names the track name button with its rename purpose and the track name', () => {
        render(<TrackHeaderSection track={mockTrack} />);
        const renameButton = screen.getByRole('button', { name: 'Rename track: Test Track' });
        expect(renameButton).toHaveAccessibleName('Rename track: Test Track');
    });

    it('names the title heading by the track name, at rest and while renaming', () => {
        render(<TrackHeaderSection track={mockTrack} />);
        expect(screen.getByRole('heading', { level: 2, name: 'Test Track' })).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Rename track: Test Track' }));
        expect(screen.getByRole('heading', { level: 2, name: 'Test Track' })).toBeInTheDocument();
    });

    it('labels the editing name field with the authoritative track name and keeps it stable while typing', () => {
        render(<TrackHeaderSection track={mockTrack} />);
        fireEvent.click(screen.getByRole('button', { name: 'Rename track: Test Track' }));
        const nameInput = screen.getByRole('textbox', { name: 'Track name for Test Track' });
        expect(nameInput).toHaveAccessibleName('Track name for Test Track');
        expect(nameInput).toHaveValue('Test Track');

        fireEvent.change(nameInput, { target: { value: 'Renamed Track' } });
        const editedInput = screen.getByRole('textbox', { name: 'Track name for Test Track' });
        expect(editedInput).toHaveAccessibleName('Track name for Test Track');
        expect(editedInput).toHaveValue('Renamed Track');
    });

    it('shows no kind beside an audio track name', () => {
        render(<TrackHeaderSection track={mockTrack} />);
        expect(screen.queryByText(/^audio$/i)).not.toBeInTheDocument();
    });

    it('should render freeze button', () => {
        render(<TrackHeaderSection track={mockTrack} />);
        expect(screen.getByRole('button', { name: 'Freeze' })).toBeInTheDocument();
    });

    it('should show Unfreeze for frozen tracks', () => {
        const frozenTrack = { ...mockTrack, frozen: true, freezeState: { status: 'frozen' as const } };
        render(<TrackHeaderSection track={frozenTrack} />);
        expect(screen.getByText(/Unfreeze/i)).toBeInTheDocument();
    });

    it('should not render freeze button for folder tracks', () => {
        const folderTrack = { ...mockTrack, kind: 'folder' as const };
        render(<TrackHeaderSection track={folderTrack} />);
        expect(screen.queryByText(/Freeze|Unfreeze/i)).not.toBeInTheDocument();
    });

    it('shows no kind beside a MIDI track name', () => {
        render(<TrackHeaderSection track={{ ...mockTrack, kind: 'midi' }} />);
        expect(screen.queryByText(/^midi$/i)).not.toBeInTheDocument();
    });

    it.each([
        ['bus', 'Bus'],
        ['folder', 'Folder'],
    ] as const)('shows the kind beside a %s track name', (kind, label) => {
        render(<TrackHeaderSection track={{ ...mockTrack, kind }} />);
        expect(screen.getByText(label)).toBeInTheDocument();
    });

    it('renders uppercase VCA kind and omits freeze controls for vca tracks', () => {
        const vcaTrack = { ...mockTrack, kind: 'vca' as const };
        render(<TrackHeaderSection track={vcaTrack} />);
        expect(screen.getByText('VCA')).toBeInTheDocument();
        expect(screen.queryByText(/Freeze|Unfreeze/i)).not.toBeInTheDocument();
    });

    it('should render color picker', () => {
        render(<TrackHeaderSection track={mockTrack} />);
        expect(screen.getByText('Color')).toBeInTheDocument();
    });

    it('should render color preset buttons', () => {
        render(<TrackHeaderSection track={mockTrack} />);
        const colorButtons = screen.getAllByLabelText(/Set color/i);
        expect(colorButtons).toHaveLength(TRACK_COLOR_SWATCHES.length);
    });

    it('should call setTrackColor when color is selected', () => {
        render(<TrackHeaderSection track={mockTrack} />);
        const colorButtons = screen.getAllByLabelText(/Set color/i);
        const secondColorButton = colorButtons[1];
        if (!secondColorButton) {
            throw new Error('expected a second color preset button');
        }
        fireEvent.click(secondColorButton);
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'setTrackColor',
            payload: { trackId: 'track-1', color: secondSwatch.value },
        });
    });

    it('marks the active color preset aria-pressed true and others false', () => {
        render(<TrackHeaderSection track={mockTrack} />);
        // mockTrack.color is firstSwatch.value — the first preset.
        const colorButtons = screen.getAllByLabelText(/Set color/i);
        expect(colorButtons[0]).toHaveAttribute('aria-pressed', 'true');
        expect(colorButtons[1]).toHaveAttribute('aria-pressed', 'false');
    });

    it('gives every track color chip a distinct spoken label matching TRACK_COLOR_SWATCHES', () => {
        render(<TrackColorSection track={mockTrack} />);
        const chips = screen.getAllByRole('button', { name: /^Set color / });
        const labels = chips.map((chip) => chip.getAttribute('aria-label'));

        expect(labels).toEqual(TRACK_COLOR_SWATCHES.map((swatch) => swatch.label));
        expect(new Set(labels).size).toBe(TRACK_COLOR_SWATCHES.length);
        for (const label of labels) {
            expect(label).not.toContain('oklch');
            expect(label).not.toMatch(/\d/);
        }
    });

    it('dispatches setTrackColor with muted coral oklch value when "Set color muted coral" is clicked', () => {
        render(<TrackColorSection track={mockTrack} />);
        fireEvent.click(screen.getByRole('button', { name: 'Set color muted coral' }));
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'setTrackColor',
            payload: { trackId: 'track-1', color: 'oklch(0.40 0.07 20)' },
        });
    });

    it('marks zero track color chips pressed when track.color is a custom color', () => {
        render(<TrackColorSection track={{ ...mockTrack, color: '#123456' }} />);
        const chips = screen.getAllByRole('button', { name: /^Set color / });
        expect(chips).toHaveLength(TRACK_COLOR_SWATCHES.length);
        for (const chip of chips) {
            expect(chip).toHaveAttribute('aria-pressed', 'false');
        }
    });

    it('dispatches renameTrack through executeUserAppAction when name is committed', () => {
        render(<TrackHeaderSection track={mockTrack} />);
        const nameButton = screen.getByText('Test Track');
        fireEvent.click(nameButton);
        const input = screen.getByTestId('compact-input');
        fireEvent.change(input, { target: { value: 'New Name' } });
        fireEvent.blur(input);
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'renameTrack',
            payload: { trackId: 'track-1', name: 'New Name' },
        });
    });

    it('keeps the name editor open during composing Enter and commits on ordinary Enter', () => {
        render(<TrackHeaderSection track={mockTrack} />);
        fireEvent.click(screen.getByText('Test Track'));
        const input = screen.getByTestId('compact-input');
        fireEvent.change(input, { target: { value: 'New Name' } });
        fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(screen.getByTestId('compact-input')).toHaveValue('New Name');

        fireEvent.keyDown(input, { key: 'Enter', isComposing: false });
        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'renameTrack',
            payload: { trackId: 'track-1', name: 'New Name' },
        });
        expect(screen.queryByTestId('compact-input')).not.toBeInTheDocument();
    });

    it.each(['Enter', 'Escape'])('leaves a keyboard rename on the title after %s', (key) => {
        render(<TrackHeaderSection track={mockTrack} />);
        const titleName = `Rename track: ${mockTrack.name}`;
        fireEvent.click(screen.getByRole('button', { name: titleName }));

        const unprevented = fireEvent.keyDown(screen.getByRole('textbox'), { key });

        expect(screen.getByRole('button', { name: titleName })).toHaveFocus();
        expect(unprevented).toBe(key !== 'Enter');
    });

    it('leaves focus on the page after a rename opened with the mouse', () => {
        render(<TrackHeaderSection track={mockTrack} />);
        fireEvent.click(screen.getByRole('button', { name: `Rename track: ${mockTrack.name}` }), { detail: 1 });

        fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });

        expect(document.body).toHaveFocus();
    });

    it('ignores a repeated Enter on the title', () => {
        render(<TrackHeaderSection track={mockTrack} />);
        const title = screen.getByRole('button', { name: `Rename track: ${mockTrack.name}` });

        // A prevented key press does not click the button.
        expect(fireEvent.keyDown(title, { key: 'Enter', repeat: true })).toBe(false);
        expect(fireEvent.keyDown(title, { key: 'Enter' })).toBe(true);
    });

    it('closes the name field on Escape without renaming', () => {
        render(<TrackHeaderSection track={mockTrack} />);
        fireEvent.click(screen.getByRole('button', { name: `Rename track: ${mockTrack.name}` }));
        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Discarded' } });

        fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });

        expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('dispatches freezeTrack through executeUserAppAction when freeze button is clicked on unfrozen track', () => {
        render(<TrackHeaderSection track={mockTrack} />);
        fireEvent.click(screen.getByRole('button', { name: 'Freeze' }));
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'freezeTrack',
            payload: { trackId: 'track-1' },
        });
    });

    it('dispatches unfreezeTrack through executeUserAppAction when unfreeze button is clicked on frozen track', () => {
        const frozenTrack = { ...mockTrack, frozen: true, freezeState: { status: 'frozen' as const } };
        render(<TrackHeaderSection track={frozenTrack} />);
        fireEvent.click(screen.getByText(/Unfreeze/i));
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'unfreezeTrack',
            payload: { trackId: 'track-1' },
        });
    });

    it('unfreezes a frozen track whose refresh failed', () => {
        const failedTrack = {
            ...mockTrack,
            frozen: true,
            freezeState: { status: 'error' as const, errorMessage: 'render failed' },
        };
        render(<TrackHeaderSection track={failedTrack} />);
        fireEvent.click(screen.getByText(/Unfreeze/i));
        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'unfreezeTrack',
            payload: { trackId: 'track-1' },
        });
    });

    it('starts a new render when update freeze is clicked on a stale frozen track', () => {
        const staleTrack = { ...mockTrack, frozen: true, freezeState: { status: 'stale' as const } };
        render(<TrackHeaderSection track={staleTrack} />);
        fireEvent.click(screen.getByText(/Update Freeze/i));
        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'freezeTrack',
            payload: { trackId: 'track-1' },
        });
    });
});
