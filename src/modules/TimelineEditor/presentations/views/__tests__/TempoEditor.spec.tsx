import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { TempoEditor } from '../TempoEditor';

const mockState = {
    transport: {
        tempo: 120,
        timeSignatureNumerator: 4,
        timeSignatureDenominator: 4,
    },
    tempoField: {
        tempo: 120,
        governedByMap: false,
        editable: true,
        lockReason: null as 'tempo-ramp' | 'no-transport-state' | null,
        minTempo: 20,
        maxTempo: 300,
    },
    setTempoValue: vi.fn(),
    resetTempoValue: null as (() => void) | null,
    mapOpen: false,
    setMapOpen: vi.fn(),
    handleTapTempo: vi.fn(),
    timeSignatureControl: {
        hasTransportState: true,
        editingTimeSig: false,
        numValue: '4',
        denValue: '4',
        setNumValue: vi.fn(),
        setDenValue: vi.fn(),
        startTimeSigEdit: vi.fn(),
        commitTimeSig: vi.fn(),
        cancelTimeSigEdit: vi.fn(),
        timeSignatureField: {
            numerator: 4,
            denominator: 4,
            baseNumerator: 4,
            baseDenominator: 4,
            changeBeat: null as number | null,
            editTarget: 'base' as 'base' | 'event',
            isMidBarEvent: false,
            differsFromBase: false,
            hasBeatZeroOverride: false,
        },
        timeSigEditTarget: null as
            | {
                  kind: 'event';
                  beat: number;
                  initialNumerator: number;
                  initialDenominator: number;
                  baseNumerator: number;
                  baseDenominator: number;
              }
            | {
                  kind: 'base';
                  initialNumerator: number;
                  initialDenominator: number;
                  hasBeatZeroOverride: boolean;
              }
            | null,
    },
    newBeat: '',
    setNewBeat: vi.fn(),
    newTempo: '',
    setNewTempo: vi.fn(),
    newCurve: 'instant' as 'instant' | 'linear',
    setNewCurve: vi.fn(),
    editingChangeId: null as string | null,
    editingChangeTempo: '',
    setEditingChangeTempo: vi.fn(),
    handleAddTempoChange: vi.fn(),
    startEditChange: vi.fn(),
    commitEditChange: vi.fn(),
    cancelEditChange: vi.fn(),
    removeChange: vi.fn(),
    tempoMap: { changes: [] as { id: string; beat: number; tempo: number; curve: 'instant' | 'linear' }[] },
};

// Mock hooks
vi.mock('../../hooks/useTempoEditorState', () => ({
    // A new object each render, as the hook returns; the popover rows re-render only for one.
    useTempoEditorState: vi.fn(() => ({ ...mockState, tempoField: mockState.tempoField })),
}));

// Mock child components
vi.mock('#/components/ui/tooltip', () => ({
    Tooltip: ({ children }: any) => <div>{children}</div>,
    TooltipTrigger: ({ children }: any) => <div>{children}</div>,
    TooltipContent: ({ children }: any) => <div>{children}</div>,
}));

type MockValueFieldProps = {
    value: number;
    onChange: (value: number) => void;
    onReset?: () => void;
    readOnly?: boolean;
    min?: number;
    max?: number;
    commitMode?: 'live' | 'release';
    ariaLabel?: string;
    ariaDescribedBy?: string;
};

// The accessible name is rendered onto the control itself. A name the view puts
// on a wrapper instead would leave this input anonymous, which is the state the
// review found: `aria-label` on a role-less div has no ARIA mapping.
vi.mock('#/components/daw/ValueField', () => ({
    ValueField: ({
        value,
        onChange,
        onReset,
        readOnly,
        min,
        max,
        commitMode,
        ariaLabel,
        ariaDescribedBy,
    }: MockValueFieldProps) => (
        <input
            type="number"
            data-testid="tempo-input"
            aria-label={ariaLabel}
            aria-describedby={ariaDescribedBy}
            value={value}
            readOnly={readOnly}
            min={min}
            max={max}
            data-commit-mode={commitMode}
            data-has-reset={onReset === undefined ? 'no' : 'yes'}
            onChange={(event) => onChange(parseFloat(event.target.value))}
            onDoubleClick={() => onReset?.()}
        />
    ),
}));

describe('TempoEditor', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        // The field, tap tempo and the map live in the Tempo popover.
        mockState.mapOpen = true;
        mockState.timeSignatureControl.hasTransportState = true;
        mockState.timeSignatureControl.editingTimeSig = false;
        mockState.timeSignatureControl.numValue = '4';
        mockState.timeSignatureControl.denValue = '4';
        mockState.timeSignatureControl.timeSignatureField = {
            numerator: 4,
            denominator: 4,
            baseNumerator: 4,
            baseDenominator: 4,
            changeBeat: null,
            editTarget: 'base',
            isMidBarEvent: false,
            differsFromBase: false,
            hasBeatZeroOverride: false,
        };
        mockState.timeSignatureControl.timeSigEditTarget = null;
        mockState.editingChangeId = null;
        mockState.editingChangeTempo = '';
        mockState.newBeat = '';
        mockState.newTempo = '';
        mockState.newCurve = 'instant';
        mockState.tempoMap = { changes: [] };
        mockState.transport.tempo = 120;
        mockState.tempoField = {
            tempo: 120,
            governedByMap: false,
            editable: true,
            lockReason: null,
            minTempo: 20,
            maxTempo: 300,
        };
        mockState.resetTempoValue = null;
    });

    const mapGovernedField = {
        tempo: 90,
        governedByMap: true,
        editable: true,
        lockReason: null as 'tempo-ramp' | 'no-transport-state' | null,
        minTempo: 20,
        maxTempo: 999,
    };

    it('should render current tempo and time signature', () => {
        render(<TempoEditor />);
        expect(screen.getByTestId('tempo-input')).toHaveValue(120);
        expect(screen.getByText('4/4')).toBeInTheDocument();
        expect(screen.getByLabelText('Tempo BPM')).not.toHaveAccessibleDescription();
    });

    it('should read out the map-governed tempo, not the inert base tempo', () => {
        mockState.tempoMap = { changes: [{ id: 'tc-0', beat: 0, tempo: 90, curve: 'instant' }] };
        mockState.transport.tempo = 120;
        mockState.tempoField = mapGovernedField;

        render(<TempoEditor />);

        expect(screen.getByTestId('tempo-input')).toHaveValue(90);
        expect(screen.getByLabelText('Tempo BPM')).toHaveAccessibleDescription(
            'Tempo at the playhead. Editing changes the tempo-map event that governs it.'
        );
        expect(
            screen.getAllByText('Tempo at the playhead. Editing changes the tempo-map event that governs it.')
        ).toHaveLength(2);
    });

    it('should still commit edits through setTempoValue while the map governs', () => {
        mockState.tempoMap = { changes: [{ id: 'tc-0', beat: 0, tempo: 90, curve: 'instant' }] };
        mockState.tempoField = mapGovernedField;

        render(<TempoEditor />);
        fireEvent.change(screen.getByTestId('tempo-input'), { target: { value: '128' } });

        expect(mockState.setTempoValue).toHaveBeenCalledWith(128);
    });

    it('should clamp to the tempo-map range, not the base range, while a map governs', () => {
        mockState.tempoField = mapGovernedField;

        render(<TempoEditor />);

        // A tempo-map change legally holds 400 BPM; a max of 300 would let one
        // pixel of drag narrow it to 300 before onChange ever fired.
        expect(screen.getByTestId('tempo-input')).toHaveAttribute('max', '999');
        expect(screen.getByTestId('tempo-input')).toHaveAttribute('min', '20');
    });

    it('should commit on release so a drag is one history entry, not one per pixel', () => {
        render(<TempoEditor />);

        expect(screen.getByTestId('tempo-input')).toHaveAttribute('data-commit-mode', 'release');
    });

    it('should make the field read-only inside a tempo ramp and say why', () => {
        mockState.tempoField = { ...mapGovernedField, tempo: 110, editable: false, lockReason: 'tempo-ramp' };

        render(<TempoEditor />);

        expect(screen.getByTestId('tempo-input')).toHaveValue(110);
        expect(screen.getByTestId('tempo-input')).toHaveAttribute('readonly');
        expect(screen.getByLabelText('Tempo BPM')).toHaveAccessibleDescription(
            'The playhead is inside a tempo ramp. Edit its end points in the tempo map.'
        );
        // The field description and both tooltips name the reason — TAP used to
        // keep offering "Tap to set tempo" while refusing.
        expect(
            screen.getAllByText('The playhead is inside a tempo ramp. Edit its end points in the tempo map.')
        ).toHaveLength(3);
        expect(screen.queryByText('Tap to set tempo')).toBeNull();
    });

    it('should make the field read-only before the transport state arrives and say why', () => {
        mockState.tempoField = {
            ...mapGovernedField,
            editable: false,
            lockReason: 'no-transport-state',
        };

        render(<TempoEditor />);

        expect(screen.getByTestId('tempo-input')).toHaveAttribute('readonly');
        expect(screen.getByLabelText('Tempo BPM')).toHaveAccessibleDescription(
            'The transport state has not loaded yet.'
        );
        expect(screen.getAllByText('The transport state has not loaded yet.')).toHaveLength(3);
        expect(screen.getByTestId('tempo-lock-reason')).toHaveTextContent('Loading');
    });

    it('should name the field on the control itself, not on a wrapper ARIA ignores', () => {
        render(<TempoEditor />);

        expect(screen.getByLabelText('Tempo BPM')).toBe(screen.getByTestId('tempo-input'));
    });

    it('should render the lock reason as visible text, not only inside a hover tooltip', () => {
        // The tooltip is hover-only: unreachable by touch, and the trigger has no
        // `tabIndex`, so it is unreachable by keyboard too. Drives between the two
        // states — no badge when the field is editable, a named badge when locked.
        const { unmount } = render(<TempoEditor />);
        expect(screen.queryByTestId('tempo-lock-reason')).toBeNull();
        unmount();

        mockState.tempoField = { ...mapGovernedField, tempo: 110, editable: false, lockReason: 'tempo-ramp' };
        render(<TempoEditor />);

        expect(screen.getByTestId('tempo-lock-reason')).toHaveTextContent('Ramp');
        expect(screen.getByTestId('tempo-lock-reason')).not.toHaveClass('uppercase');
    });

    it('should keep TAP focused but refuse its write when a tempo lock arrives', () => {
        const { rerender } = render(<TempoEditor />);
        const tapButton = screen.getByLabelText('Tap tempo');
        tapButton.focus();

        mockState.tempoField = { ...mapGovernedField, editable: false, lockReason: 'tempo-ramp' };
        rerender(<TempoEditor />);

        expect(tapButton).toHaveFocus();
        expect(tapButton).not.toBeDisabled();
        expect(tapButton).toHaveAttribute('aria-disabled', 'true');

        fireEvent.click(tapButton);
        expect(mockState.handleTapTempo).not.toHaveBeenCalled();
    });

    it('should keep TAP live while the transport runs, the state tap tempo is most for', () => {
        mockState.tempoField = mapGovernedField;

        render(<TempoEditor />);
        const tapButton = screen.getByLabelText('Tap tempo');
        expect(tapButton).not.toBeDisabled();

        fireEvent.click(tapButton);
        expect(mockState.handleTapTempo).toHaveBeenCalledTimes(1);
    });

    it('should wire no double-click reset when the hook withholds one', () => {
        mockState.tempoField = mapGovernedField;
        mockState.resetTempoValue = null;

        render(<TempoEditor />);
        fireEvent.doubleClick(screen.getByTestId('tempo-input'));

        expect(screen.getByTestId('tempo-input')).toHaveAttribute('data-has-reset', 'no');
        expect(mockState.setTempoValue).not.toHaveBeenCalled();
    });

    it('should route double-click reset through the hook when one is offered', () => {
        const reset = vi.fn();
        mockState.resetTempoValue = reset;

        render(<TempoEditor />);
        fireEvent.doubleClick(screen.getByTestId('tempo-input'));

        expect(reset).toHaveBeenCalledTimes(1);
        // The view must not invent its own 120 — that write bypassed the command
        // layer and overwrote tempo-map events with no history entry.
        expect(mockState.setTempoValue).not.toHaveBeenCalled();
    });

    it('should call handleTapTempo when TAP is clicked', () => {
        render(<TempoEditor />);
        const tapButton = screen.getByText('Tap');
        fireEvent.click(tapButton);

        expect(mockState.handleTapTempo).toHaveBeenCalled();
    });

    it('should draw Tap as a small key with the same variant and size as other keys', () => {
        render(<TempoEditor />);
        const tapButton = screen.getByRole('button', { name: 'Tap tempo' });

        expect(tapButton).toHaveTextContent(/^Tap$/);
        expect(tapButton).toHaveAttribute('data-variant', 'default');
        expect(tapButton).toHaveAttribute('data-size', 'sm');
    });

    it('should open the Tempo popover, which holds the map, from the BPM readout', () => {
        mockState.mapOpen = false;
        render(<TempoEditor />);
        expect(screen.queryByRole('dialog', { name: 'Tempo' })).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Tempo: 120 BPM. Click to edit.' }));

        expect(mockState.setMapOpen).toHaveBeenCalledWith(true);
    });

    it.each([
        { tempo: 120, shown: '120' },
        { tempo: 98.25, shown: '98.25' },
        { tempo: 98.5, shown: '98.5' },
        { tempo: 133.33333, shown: '133.33' },
    ])('should read $tempo as $shown on the BPM readout', ({ tempo, shown }) => {
        mockState.tempoField = { ...mapGovernedField, tempo };

        render(<TempoEditor />);

        expect(screen.getByTestId('transport-tempo')).toHaveTextContent(new RegExp(`^${shown}BPM$`));
    });

    it('should still open the popover, and say why in the bar, while a ramp locks the field', () => {
        mockState.mapOpen = false;
        mockState.tempoField = { ...mapGovernedField, editable: false, lockReason: 'tempo-ramp' };
        render(<TempoEditor />);

        expect(screen.getByRole('status')).toHaveTextContent(
            'Tempo field locked: the playhead is inside a tempo ramp.'
        );
        fireEvent.click(screen.getByTestId('transport-tempo'));

        expect(mockState.setMapOpen).toHaveBeenCalledWith(true);
    });

    it('should call startTimeSigEdit when time signature is clicked', () => {
        mockState.mapOpen = false;
        render(<TempoEditor />);
        const timeSigButton = screen.getByText('4/4');
        fireEvent.click(timeSigButton);

        expect(mockState.timeSignatureControl.startTimeSigEdit).toHaveBeenCalled();
    });

    it('should render time signature edit inputs and call setNumValue/setDenValue on change', () => {
        mockState.mapOpen = false;
        mockState.timeSignatureControl.editingTimeSig = true;
        mockState.timeSignatureControl.numValue = '3';
        mockState.timeSignatureControl.denValue = '8';
        render(<TempoEditor />);

        const numeratorInput = screen.getByLabelText('Time signature numerator');
        expect(numeratorInput).toHaveValue(3);
        fireEvent.change(numeratorInput, { target: { value: '5' } });
        expect(mockState.timeSignatureControl.setNumValue).toHaveBeenCalledWith('5');

        const denominatorSelect = screen.getByLabelText('Time signature denominator');
        expect(denominatorSelect).toHaveValue('8');
        fireEvent.change(denominatorSelect, { target: { value: '16' } });
        expect(mockState.timeSignatureControl.setDenValue).toHaveBeenCalledWith('16');
    });

    it('should commit time signature on Enter and cancel on Escape', () => {
        mockState.mapOpen = false;
        mockState.timeSignatureControl.editingTimeSig = true;
        render(<TempoEditor />);
        const numeratorInput = screen.getByLabelText('Time signature numerator');

        fireEvent.keyDown(numeratorInput, { key: 'Enter', isComposing: true });
        expect(mockState.timeSignatureControl.commitTimeSig).not.toHaveBeenCalled();

        fireEvent.keyDown(numeratorInput, { key: 'Enter' });
        expect(mockState.timeSignatureControl.commitTimeSig).toHaveBeenCalledTimes(1);

        fireEvent.keyDown(numeratorInput, { key: 'Escape' });
        expect(mockState.timeSignatureControl.cancelTimeSigEdit).toHaveBeenCalledTimes(1);
    });

    it('should commit on Enter and cancel on Escape from the denominator select while ignoring composing events', () => {
        mockState.mapOpen = false;
        mockState.timeSignatureControl.editingTimeSig = true;
        render(<TempoEditor />);
        const denominatorSelect = screen.getByLabelText('Time signature denominator');

        fireEvent.keyDown(denominatorSelect, { key: 'Enter', isComposing: true });
        fireEvent.keyDown(denominatorSelect, { key: 'Escape', isComposing: true });
        expect(mockState.timeSignatureControl.commitTimeSig).not.toHaveBeenCalled();
        expect(mockState.timeSignatureControl.cancelTimeSigEdit).not.toHaveBeenCalled();

        fireEvent.keyDown(denominatorSelect, { key: 'Enter' });
        expect(mockState.timeSignatureControl.commitTimeSig).toHaveBeenCalledTimes(1);

        fireEvent.keyDown(denominatorSelect, { key: 'Escape' });
        expect(mockState.timeSignatureControl.cancelTimeSigEdit).toHaveBeenCalledTimes(1);
    });

    it('should commit time signature when the denominator select loses focus', () => {
        mockState.mapOpen = false;
        mockState.timeSignatureControl.editingTimeSig = true;
        render(<TempoEditor />);
        fireEvent.blur(screen.getByLabelText('Time signature denominator'));
        expect(mockState.timeSignatureControl.commitTimeSig).toHaveBeenCalledTimes(1);
    });

    it('should render the active event meter with foreground styling and event aria-label on the readout', () => {
        mockState.timeSignatureControl.timeSignatureField = {
            numerator: 6,
            denominator: 8,
            baseNumerator: 4,
            baseDenominator: 4,
            changeBeat: 148,
            editTarget: 'event',
            isMidBarEvent: false,
            differsFromBase: true,
            hasBeatZeroOverride: true,
        };
        render(<TempoEditor />);

        const button = screen.getByTestId('transport-time-signature');
        expect(button).toHaveAttribute(
            'aria-label',
            'Time signature: 6/8 (event at beat 148, project base 4/4). Click to edit.'
        );
        expect(screen.getByText('6/8')).toHaveClass('text-foreground', 'w-[4.75ch]');
        expect(
            screen.getByText('Active meter at the playhead (event at beat 148; project base 4/4). Click to edit.')
        ).toBeInTheDocument();
    });

    it('should disable opening a mid-bar meter event and explain why', () => {
        mockState.timeSignatureControl.timeSignatureField = {
            numerator: 3,
            denominator: 4,
            baseNumerator: 4,
            baseDenominator: 4,
            changeBeat: 5,
            editTarget: 'event',
            isMidBarEvent: true,
            differsFromBase: true,
            hasBeatZeroOverride: true,
        };
        render(<TempoEditor />);

        const button = screen.getByTestId('transport-time-signature');
        expect(button).toHaveAttribute('aria-disabled', 'true');
        expect(button).toHaveAttribute('aria-label', 'Time signature: 3/4 (mid-bar event at beat 5, read-only here).');
        expect(
            screen.getByText('Active meter at the playhead (mid-bar event at beat 5; cannot be edited here).')
        ).toBeInTheDocument();

        fireEvent.click(button);
        expect(mockState.timeSignatureControl.startTimeSigEdit).not.toHaveBeenCalled();
    });

    it('should disable the meter button while transport state has not loaded', () => {
        mockState.timeSignatureControl.hasTransportState = false;
        render(<TempoEditor />);

        const button = screen.getByTestId('transport-time-signature');
        expect(button).toHaveAttribute('aria-disabled', 'true');
        expect(button).toHaveAttribute('aria-label', 'Time signature: 4/4 (transport state not loaded yet).');
        expect(screen.getByText('The transport state has not loaded yet.')).toBeInTheDocument();

        fireEvent.click(button);
        expect(mockState.timeSignatureControl.startTimeSigEdit).not.toHaveBeenCalled();
    });

    it('should show the portaled event scope note linked via a generated aria-describedby id when editing a meter event', () => {
        mockState.timeSignatureControl.editingTimeSig = true;
        mockState.timeSignatureControl.numValue = '6';
        mockState.timeSignatureControl.denValue = '8';
        mockState.timeSignatureControl.timeSigEditTarget = {
            kind: 'event',
            beat: 148,
            initialNumerator: 6,
            initialDenominator: 8,
            baseNumerator: 4,
            baseDenominator: 4,
        };
        render(<TempoEditor />);

        const note = screen.getByTestId('transport-time-signature-scope');
        expect(note).toHaveClass('pointer-events-none');
        expect(note.className).not.toMatch(/border|rounded|\bp[xy]-/);
        expect(note).toHaveAccessibleName('Time signature edit scope');
        expect(screen.getByRole('note')).toBe(note);
        expect(note).toHaveTextContent('Meter event · beat 148');
        expect(note).toHaveTextContent('Updates this event only. Project base is 4/4.');
        expect(note.id).not.toBe('');
        expect(note.id).not.toBe('time-signature-scope-description');
        expect(screen.getByLabelText('Time signature numerator')).toHaveAttribute('aria-describedby', note.id);
        expect(screen.getByLabelText('Time signature denominator')).toHaveAttribute('aria-describedby', note.id);
        expect(screen.getByLabelText('Time signature numerator')).toHaveAccessibleDescription(/Meter event · beat 148/);
        expect(screen.getByLabelText('Time signature denominator')).toHaveAccessibleDescription(
            /Meter event · beat 148/
        );
    });

    it('should show the project base scope note and beat-0 override warning when editing base meter', () => {
        mockState.timeSignatureControl.editingTimeSig = true;
        mockState.timeSignatureControl.timeSigEditTarget = {
            kind: 'base',
            initialNumerator: 4,
            initialDenominator: 4,
            hasBeatZeroOverride: true,
        };
        render(<TempoEditor />);

        const note = screen.getByTestId('transport-time-signature-scope');
        expect(note).toHaveTextContent('Project base meter');
        expect(note).toHaveTextContent('A meter event at beat 0 currently overrides it.');
    });

    it('should show the project base scope note as its heading alone when nothing overrides it', () => {
        mockState.timeSignatureControl.editingTimeSig = true;
        mockState.timeSignatureControl.timeSigEditTarget = {
            kind: 'base',
            initialNumerator: 4,
            initialDenominator: 4,
            hasBeatZeroOverride: false,
        };
        render(<TempoEditor />);

        const note = screen.getByRole('note', { name: 'Time signature edit scope' });
        expect(note).toHaveTextContent(/^Project base meter$/);
        expect(screen.getByLabelText('Time signature numerator')).toHaveAttribute('aria-describedby', note.id);
        expect(screen.getByLabelText('Time signature denominator')).toHaveAccessibleDescription('Project base meter');
    });

    it('should render "No tempo changes" when the map is open and empty', () => {
        mockState.mapOpen = true;
        render(<TempoEditor />);
        const emptyLine = screen.getByText('No tempo changes');
        expect(emptyLine).toHaveClass('px-1.5', 'py-1', 'leading-5');
        expect(emptyLine).not.toHaveClass('text-center');
    });

    it('should render tempo change rows and start editing when the tempo is clicked', () => {
        mockState.mapOpen = true;
        mockState.tempoMap = { changes: [{ id: 'c1', beat: 4, tempo: 140, curve: 'linear' }] };
        render(<TempoEditor />);

        expect(screen.getByText('Beat 4')).toBeInTheDocument();
        const tempoButton = screen.getByLabelText('140 BPM at beat 4. Click to edit.');
        fireEvent.click(tempoButton);
        expect(mockState.startEditChange).toHaveBeenCalledWith(mockState.tempoMap.changes[0]);
    });

    it('should draw both curve types as the same plain text', () => {
        mockState.mapOpen = true;
        mockState.tempoMap = {
            changes: [
                { id: 'c1', beat: 4, tempo: 140, curve: 'linear' },
                { id: 'c2', beat: 8, tempo: 150, curve: 'instant' },
            ],
        };
        render(<TempoEditor />);

        const linearText = screen.getByText('linear', { selector: 'span' });
        const instantText = screen.getByText('instant', { selector: 'span' });
        expect(linearText).toHaveClass('pl-[9px]', 'text-muted-foreground');
        expect(instantText.className).toBe(linearText.className);
        expect(linearText.className).not.toMatch(/\bbg-/);
    });

    it('should lay the map rows and the add row out on the same columns', () => {
        mockState.tempoMap = { changes: [{ id: 'c1', beat: 4, tempo: 140, curve: 'linear' }] };
        render(<TempoEditor />);

        const mapRow = screen.getByRole('button', { name: 'Remove tempo change at beat 4' }).parentElement;
        const addRow = screen.getByRole('button', { name: 'Add tempo change' }).parentElement;
        const columns = ['grid', 'grid-cols-[5rem_5rem_minmax(0,1fr)_1.5rem]', 'gap-1', 'px-1.5'];
        expect(mapRow).toHaveClass(...columns);
        expect(addRow).toHaveClass(...columns);
        // Without the same reserved gutter, a scrolling list would push its columns off the add row's.
        expect(mapRow?.parentElement).toHaveClass('overflow-y-auto', '[scrollbar-gutter:stable]');
        expect(addRow).toHaveClass('overflow-hidden', '[scrollbar-gutter:stable]');
    });

    it('should name a row with the two decimals it shows', () => {
        mockState.tempoMap = { changes: [{ id: 'c1', beat: 16 / 3, tempo: 380 / 3, curve: 'linear' }] };
        const { rerender } = render(<TempoEditor />);

        const value = screen.getByRole('button', { name: '126.67 BPM at beat 5.33. Click to edit.' });
        expect(value).toHaveTextContent(/^126\.67$/);
        expect(screen.getByText('Beat 5.33')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Remove tempo change at beat 5.33' })).toBeInTheDocument();

        mockState.editingChangeId = 'c1';
        rerender(<TempoEditor />);

        expect(screen.getByRole('spinbutton', { name: 'Edit tempo at beat 5.33' })).toBeInTheDocument();
    });

    it('should remove a tempo change when the trash button is clicked', () => {
        mockState.mapOpen = true;
        mockState.tempoMap = { changes: [{ id: 'c1', beat: 4, tempo: 140, curve: 'linear' }] };
        render(<TempoEditor />);

        fireEvent.click(screen.getByLabelText('Remove tempo change at beat 4'));
        expect(mockState.removeChange).toHaveBeenCalledWith('c1');
    });

    it('should render an editable input for the change being edited and commit/cancel it', () => {
        mockState.mapOpen = true;
        mockState.editingChangeId = 'c1';
        mockState.editingChangeTempo = '145';
        mockState.tempoMap = { changes: [{ id: 'c1', beat: 4, tempo: 140, curve: 'linear' }] };
        render(<TempoEditor />);

        const editInput = screen.getByLabelText('Edit tempo at beat 4');
        expect(editInput).toHaveValue(145);

        fireEvent.change(editInput, { target: { value: '150' } });
        expect(mockState.setEditingChangeTempo).toHaveBeenCalledWith('150');

        fireEvent.keyDown(editInput, { key: 'Enter', isComposing: true });
        expect(mockState.commitEditChange).not.toHaveBeenCalled();

        fireEvent.keyDown(editInput, { key: 'Enter' });
        expect(mockState.commitEditChange).toHaveBeenCalledTimes(1);

        fireEvent.keyDown(editInput, { key: 'Escape' });
        expect(mockState.cancelEditChange).toHaveBeenCalledTimes(1);

        fireEvent.blur(editInput);
        expect(mockState.commitEditChange).toHaveBeenCalledTimes(2);
    });

    it('should call the new tempo change setters and handleAddTempoChange', () => {
        mockState.mapOpen = true;
        render(<TempoEditor />);

        fireEvent.change(screen.getByLabelText('New tempo change beat'), { target: { value: '16' } });
        expect(mockState.setNewBeat).toHaveBeenCalledWith('16');

        fireEvent.change(screen.getByLabelText('New tempo change BPM'), { target: { value: '128' } });
        expect(mockState.setNewTempo).toHaveBeenCalledWith('128');

        fireEvent.change(screen.getByLabelText('New tempo change curve type'), { target: { value: 'linear' } });
        expect(mockState.setNewCurve).toHaveBeenCalledWith('linear');

        fireEvent.click(screen.getByLabelText('Add tempo change'));
        expect(mockState.handleAddTempoChange).toHaveBeenCalledTimes(1);
    });

    it('should show persistent visible Beat, BPM, and Curve labels linked to add controls even when populated', () => {
        mockState.mapOpen = true;
        mockState.newBeat = '0';
        mockState.newTempo = '120';
        mockState.newCurve = 'instant';
        render(<TempoEditor />);

        // The BPM readout has the same caption, so the labels are read inside the map.
        const map = within(screen.getByRole('region', { name: 'Tempo map editor' }));
        const beatLabel = map.getByText('Beat');
        const bpmLabel = map.getByText('BPM');
        const curveLabel = map.getByText('Curve');

        const beatInput = screen.getByLabelText('New tempo change beat');
        const bpmInput = screen.getByLabelText('New tempo change BPM');
        const curveSelect = screen.getByLabelText('New tempo change curve type');

        expect(beatLabel).toHaveAttribute('for', beatInput.id);
        expect(bpmLabel).toHaveAttribute('for', bpmInput.id);
        expect(curveLabel).toHaveAttribute('for', curveSelect.id);
        expect(beatInput).toHaveValue(0);
        expect(bpmInput).toHaveValue(120);
    });

    it('should widen the tempo map dialog and prevent two-digit beat labels from wrapping', () => {
        mockState.mapOpen = true;
        mockState.tempoMap = {
            changes: [
                { id: 'c1', beat: 8, tempo: 120, curve: 'instant' },
                { id: 'c2', beat: 24, tempo: 140, curve: 'linear' },
            ],
        };
        render(<TempoEditor />);

        expect(screen.getByRole('dialog', { name: 'Tempo' })).toHaveClass('w-[22rem]');

        const singleDigitBeat = screen.getByText('Beat 8');
        const twoDigitBeat = screen.getByText('Beat 24');
        expect(singleDigitBeat).toHaveClass('min-w-16', 'whitespace-nowrap');
        expect(twoDigitBeat).toHaveClass('min-w-16', 'whitespace-nowrap');
    });

    it('should reserve non-wrapping width across integer and fractional tempos', () => {
        for (const tempo of [120, 98.09, 300.99, 999.99]) {
            mockState.transport.tempo = tempo;
            mockState.tempoField = {
                ...mockState.tempoField,
                tempo,
                maxTempo: tempo > 300 ? 999 : 300,
            };

            const { unmount } = render(<TempoEditor />);
            const tempoInput = screen.getByTestId('tempo-input');
            const tempoWrapper = screen.getByTestId('transport-tempo-bpm');
            const readout = screen.getByTestId('transport-tempo').firstElementChild;

            expect(tempoInput).toHaveValue(tempo);
            expect(tempoWrapper).toHaveClass('min-w-24', 'shrink-0');
            expect(tempoWrapper).not.toHaveClass('w-16');
            expect(readout).toHaveClass('w-[5.5ch]', 'tabular-nums', 'text-[13px]');

            unmount();
        }
    });
});
