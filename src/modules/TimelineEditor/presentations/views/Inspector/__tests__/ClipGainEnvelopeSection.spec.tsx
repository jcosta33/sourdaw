import { type ReactNode } from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { gainEnvelopeStore } from '#/modules/Arrangement/stores';
import { getClipGainEnvelope } from '#/modules/Arrangement/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { CLIP_LOOP_WINDOW_BEAT_TOLERANCE } from '#/utils/clipLoopOrigin';

import { ClipGainEnvelopeSection } from '../ClipGainEnvelopeSection';

vi.mock('#/components/ui/button', () => ({
    Button: ({
        children,
        onClick,
        disabled,
        variant,
        size,
        className,
        'aria-label': ariaLabel,
        title,
    }: {
        children: ReactNode;
        onClick?: () => void;
        disabled?: boolean;
        variant?: string;
        size?: string;
        className?: string;
        'aria-label'?: string;
        title?: string;
    }) => (
        <button
            type="button"
            onClick={onClick}
            disabled={disabled}
            className={className}
            data-variant={variant}
            data-size={size}
            aria-label={ariaLabel}
            title={title}
        >
            {children}
        </button>
    ),
}));

vi.mock('#/components/ui/switch', () => ({
    Switch: ({
        checked,
        onCheckedChange,
        'aria-label': ariaLabel,
    }: {
        checked: boolean;
        onCheckedChange: (checked: boolean) => void;
        'aria-label'?: string;
    }) => (
        <button
            type="button"
            role="switch"
            aria-checked={checked}
            aria-label={ariaLabel}
            onClick={() => onCheckedChange(!checked)}
        />
    ),
}));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/useCases')>();
    return {
        ...actual,
        getClipGainEnvelope: vi.fn(() => ({ enabled: false, points: [] })),
    };
});

// Toggle, add, remove and reset dispatch through the command path (#4617); the
// assertions below pin the dispatched actions, not the bare use cases. The
// action-routed graph pulls more of the barrel in than the view itself calls,
// so the mock has to supply every name the graph imports.
vi.mock('#/modules/Command/useCases', () => ({
    isAppActionConflictError: vi.fn(() => false),
    commitUndoEntry: vi.fn(),
    createUndoEntry: vi.fn(),
    commitRedoInverseCapture: vi.fn(),
    readUndoEntryForInverse: vi.fn<typeof import('#/modules/Command/useCases').readUndoEntryForInverse>(() => null),

    describeAppActionRefusal: vi.fn(),
    isAppActionAdmissionRefusal: vi.fn(),
    executeUserAppAction: vi.fn(),
    getExecutableAppActionEffect: vi.fn(() => null),
    executeAppAction: vi.fn().mockResolvedValue(undefined),
    executeAppActionBatch: vi.fn().mockResolvedValue([]),
    pushUndoEntry: vi.fn(),
    REDO_NOT_APPLIED: Symbol('REDO_NOT_APPLIED'),
    UNDO_CONFLICT: Symbol('UNDO_CONFLICT'),
    isAppActionCommittedError: vi.fn(() => false),
    resetActionReplayAuthority: vi.fn(),
    syncActionReplayMetadata: vi.fn(),
}));

describe('ClipGainEnvelopeSection', () => {
    const defaultProps = {
        clipId: 'clip-1',
        duration: 8,
    };

    beforeEach(() => {
        vi.clearAllMocks();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('renders flat Gain envelope row with point count toggle and switch', () => {
        render(<ClipGainEnvelopeSection {...defaultProps} />);
        expect(screen.getByText('Gain envelope')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: '0 points' })).toHaveAttribute('aria-expanded', 'false');
        expect(screen.getByRole('switch', { name: 'Enable gain envelope' })).toHaveAttribute('aria-checked', 'false');
    });

    it('reveals Add breakpoint and Reset gain envelope controls when point count is expanded', () => {
        render(<ClipGainEnvelopeSection {...defaultProps} />);
        fireEvent.click(screen.getByRole('button', { name: '0 points' }));

        expect(screen.getByRole('button', { name: '0 points' })).toHaveAttribute('aria-expanded', 'true');
        expect(screen.getByLabelText('Add breakpoint')).toBeInTheDocument();
        expect(screen.getByLabelText('Reset gain envelope')).toBeInTheDocument();
    });

    it('dispatches a guarded toggle with the pre-toggle enabled value', () => {
        vi.spyOn(gainEnvelopeStore, 'getSnapshot').mockReturnValue({
            envelopes: {
                'clip-1': { clipId: 'clip-1', enabled: false, points: [] },
            },
        });
        render(<ClipGainEnvelopeSection {...defaultProps} />);
        fireEvent.click(screen.getByRole('switch', { name: 'Enable gain envelope' }));
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'toggleClipGainEnvelope',
            payload: { clipId: 'clip-1', expectedEnabled: false },
        });
    });

    it('omits expectedEnabled when toggling a clip with no stored envelope yet', () => {
        vi.spyOn(gainEnvelopeStore, 'getSnapshot').mockReturnValue({ envelopes: {} });
        vi.mocked(getClipGainEnvelope).mockReturnValue({
            clipId: 'clip-1',
            enabled: true,
            points: [],
        });
        render(<ClipGainEnvelopeSection {...defaultProps} />);
        fireEvent.click(screen.getByRole('switch', { name: 'Disable gain envelope' }));
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'toggleClipGainEnvelope',
            payload: { clipId: 'clip-1' },
        });
    });

    it('dispatches an add breakpoint at the midpoint', async () => {
        render(<ClipGainEnvelopeSection {...defaultProps} />);
        fireEvent.click(screen.getByRole('button', { name: '0 points' }));
        await act(async () => {
            fireEvent.click(screen.getByLabelText('Add breakpoint'));
        });
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'addGainEnvelopePoint',
            payload: { clipId: 'clip-1', beatOffset: 4, gainDb: 0 },
        });
    });

    it('dispatches a reset', () => {
        render(<ClipGainEnvelopeSection {...defaultProps} />);
        fireEvent.click(screen.getByRole('button', { name: '0 points' }));
        fireEvent.click(screen.getByLabelText('Reset gain envelope'));
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'resetClipGainEnvelope',
            payload: { clipId: 'clip-1' },
        });
    });

    it('dispatches a point removal from its row button', () => {
        vi.mocked(getClipGainEnvelope).mockReturnValue({
            clipId: 'clip-1',
            enabled: true,
            points: [{ id: 'gep-1', beatOffset: 2, gainDb: -6 }],
        });
        render(<ClipGainEnvelopeSection {...defaultProps} />);
        fireEvent.click(screen.getByRole('button', { name: '1 point' }));
        fireEvent.click(screen.getByLabelText('Remove breakpoint at beat 2'));
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'removeGainEnvelopePoint',
            payload: { clipId: 'clip-1', pointId: 'gep-1' },
        });
    });

    it('passes the subscribed envelopes map to getClipGainEnvelope', () => {
        render(<ClipGainEnvelopeSection {...defaultProps} />);
        expect(getClipGainEnvelope).toHaveBeenCalledWith('clip-1', gainEnvelopeStore.value?.envelopes ?? {});
    });

    it('disables Add breakpoint and does not dispatch when a point exists at the exact midpoint', () => {
        vi.mocked(getClipGainEnvelope).mockReturnValue({
            clipId: 'clip-1',
            enabled: true,
            points: [{ id: 'gep-mid', beatOffset: 4, gainDb: 0 }],
        });
        render(<ClipGainEnvelopeSection {...defaultProps} />);
        fireEvent.click(screen.getByRole('button', { name: '1 point' }));

        const addButton = screen.getByLabelText('Add breakpoint');
        expect(addButton).toBeDisabled();
        expect(addButton).toHaveAttribute('title', 'Breakpoint already exists at midpoint');

        fireEvent.click(addButton);
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('disables Add breakpoint when a point exists within CLIP_LOOP_WINDOW_BEAT_TOLERANCE of the midpoint', () => {
        vi.mocked(getClipGainEnvelope).mockReturnValue({
            clipId: 'clip-1',
            enabled: true,
            points: [{ id: 'gep-near-mid', beatOffset: 4 + CLIP_LOOP_WINDOW_BEAT_TOLERANCE / 2, gainDb: 0 }],
        });
        render(<ClipGainEnvelopeSection {...defaultProps} />);
        fireEvent.click(screen.getByRole('button', { name: '1 point' }));

        const addButton = screen.getByLabelText('Add breakpoint');
        expect(addButton).toBeDisabled();

        fireEvent.click(addButton);
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('disables Add breakpoint for a zero-duration clip that has the default point at beat 0', () => {
        vi.mocked(getClipGainEnvelope).mockReturnValue({
            clipId: 'clip-1',
            enabled: true,
            points: [{ id: 'gep-default', beatOffset: 0, gainDb: 0 }],
        });
        render(<ClipGainEnvelopeSection clipId="clip-1" duration={0} />);
        fireEvent.click(screen.getByRole('button', { name: '1 point' }));

        const addButton = screen.getByLabelText('Add breakpoint');
        expect(addButton).toBeDisabled();

        fireEvent.click(addButton);
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('sets the add-at-midpoint title when Add breakpoint is enabled', () => {
        vi.mocked(getClipGainEnvelope).mockReturnValue({
            clipId: 'clip-1',
            enabled: true,
            points: [{ id: 'gep-default', beatOffset: 0, gainDb: 0 }],
        });
        render(<ClipGainEnvelopeSection {...defaultProps} />);
        fireEvent.click(screen.getByRole('button', { name: '1 point' }));

        expect(screen.getByLabelText('Add breakpoint')).toHaveAttribute('title', 'Add breakpoint at midpoint');
    });

    it('ignores a second rapid Add breakpoint click while the first action is still in flight', async () => {
        let resolveAction!: () => void;
        const deferred = new Promise<void>((resolve) => {
            resolveAction = resolve;
        });
        vi.mocked(getClipGainEnvelope).mockReturnValue({
            clipId: 'clip-1',
            enabled: true,
            points: [{ id: 'gep-default', beatOffset: 0, gainDb: 0 }],
        });
        vi.mocked(executeUserAppAction).mockReturnValue(deferred);

        render(<ClipGainEnvelopeSection {...defaultProps} />);
        fireEvent.click(screen.getByRole('button', { name: '1 point' }));

        const addButton = screen.getByLabelText('Add breakpoint');
        fireEvent.click(addButton);
        fireEvent.click(addButton);

        expect(executeUserAppAction).toHaveBeenCalledTimes(1);
        expect(addButton).toBeDisabled();

        await act(async () => {
            resolveAction();
            await deferred;
        });

        expect(addButton).toBeEnabled();
    });
});
