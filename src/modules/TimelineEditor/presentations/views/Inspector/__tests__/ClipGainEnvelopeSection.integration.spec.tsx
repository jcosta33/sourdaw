import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultTrackState, gainEnvelopeStore, trackStore, type Clip, type Track } from '#/modules/Arrangement/stores';
import { getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { ClipGainEnvelopeSection } from '../ClipGainEnvelopeSection';

vi.mock('#/modules/Command/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Command/useCases')>();
    return {
        ...actual,
        executeUserAppAction: vi.fn(),
    };
});

const renderSection = (clipId: string, duration = 8) =>
    render(<ClipGainEnvelopeSection clipId={clipId} duration={duration} />);

const createdClipIds: string[] = [];

const TRACK_ID = 'track-1';

function createClip(clipId: string): Clip {
    return {
        id: clipId,
        trackId: TRACK_ID,
        name: 'Test Clip',
        startBeat: 0,
        endBeat: 8,
        type: 'audio',
        audioBufferId: 'buffer-1',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1.0,
        color: '#ff0000',
        locked: false,
        muted: false,
    };
}

function createAudioTrack(clip: Clip): Track {
    return {
        id: TRACK_ID,
        name: 'Track 1',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#ff0000',
        clips: [clip],
        devices: [],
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
        midiFx: [],
    };
}

function seedClip(clipId: string): string {
    createdClipIds.push(clipId);
    trackStore.set({
        ...structuredClone(defaultTrackState),
        tracks: [createAudioTrack(createClip(clipId))],
    });
    return clipId;
}

describe('ClipGainEnvelopeSection (integration)', () => {
    beforeEach(() => {
        trackStore.set(structuredClone(defaultTrackState));
        vi.mocked(executeUserAppAction).mockClear();
        vi.mocked(executeUserAppAction).mockImplementation((action) => {
            const handlers = getArrangementHandlers();
            if (action.type === 'addGainEnvelopePoint') {
                void handlers.addGainEnvelopePoint.execute(action);
            } else if (action.type === 'removeGainEnvelopePoint') {
                void handlers.removeGainEnvelopePoint.execute(action);
            } else if (action.type === 'toggleClipGainEnvelope') {
                void handlers.toggleClipGainEnvelope.execute(action);
            } else if (action.type === 'resetClipGainEnvelope') {
                void handlers.resetClipGainEnvelope.execute(action);
            } else {
                throw new Error(`Unhandled action in integration test mock: ${action.type}`);
            }
            return Promise.resolve(undefined);
        });
    });

    afterEach(() => {
        const handlers = getArrangementHandlers();
        while (createdClipIds.length > 0) {
            const clipId = createdClipIds.pop();
            if (clipId !== undefined) {
                void handlers.setClipGainEnvelope.execute({
                    type: 'setClipGainEnvelope',
                    payload: { clipId, envelope: null },
                });
            }
        }
        trackStore.set(structuredClone(defaultTrackState));
    });

    it('adds a midpoint breakpoint, disables Add breakpoint, and ignores repeat clicks', async () => {
        const clipId = seedClip('clip-8779-add-midpoint');
        renderSection(clipId, 8);

        expect(screen.getByRole('switch', { name: 'Disable gain envelope' })).toHaveAttribute('aria-checked', 'true');
        fireEvent.click(screen.getByRole('button', { name: '1 point' }));
        expect(screen.getByLabelText('Add breakpoint')).toBeEnabled();

        await act(async () => {
            fireEvent.click(screen.getByLabelText('Add breakpoint'));
        });

        expect(screen.getByRole('button', { name: '2 points' })).toBeInTheDocument();
        expect(screen.getByText('@4.0')).toBeInTheDocument();
        expect(screen.getByLabelText('Add breakpoint')).toBeDisabled();

        fireEvent.click(screen.getByLabelText('Add breakpoint'));

        expect(screen.getByRole('button', { name: '2 points' })).toBeInTheDocument();
        expect(screen.getAllByText('@4.0')).toHaveLength(1);
        expect(gainEnvelopeStore.value?.envelopes[clipId]?.points).toHaveLength(2);
    });

    it('removes a midpoint breakpoint, refreshes immediately, and re-enables Add breakpoint', async () => {
        const clipId = seedClip('clip-8779-remove-midpoint');
        renderSection(clipId, 8);
        fireEvent.click(screen.getByRole('button', { name: '1 point' }));

        await act(async () => {
            fireEvent.click(screen.getByLabelText('Add breakpoint'));
        });
        expect(screen.getByRole('button', { name: '2 points' })).toBeInTheDocument();
        expect(screen.getByLabelText('Add breakpoint')).toBeDisabled();

        fireEvent.click(screen.getByLabelText('Remove breakpoint at beat 4'));

        expect(screen.getByRole('button', { name: '1 point' })).toBeInTheDocument();
        expect(screen.queryByText('@4.0')).not.toBeInTheDocument();
        expect(screen.getByLabelText('Add breakpoint')).toBeEnabled();
    });

    it('toggles envelope enabled state and updates switch aria-checked and aria-label immediately', () => {
        const clipId = seedClip('clip-8779-toggle');
        renderSection(clipId, 8);

        expect(screen.getByRole('switch', { name: 'Disable gain envelope' })).toHaveAttribute('aria-checked', 'true');
        expect(screen.getByRole('button', { name: '1 point' })).toBeInTheDocument();

        fireEvent.click(screen.getByRole('switch', { name: 'Disable gain envelope' }));

        expect(executeUserAppAction).toHaveBeenNthCalledWith(1, {
            type: 'toggleClipGainEnvelope',
            payload: { clipId },
        });
        expect(screen.getByRole('switch', { name: 'Enable gain envelope' })).toHaveAttribute('aria-checked', 'false');
        const disabledEnvelope = gainEnvelopeStore.value?.envelopes[clipId];
        expect(disabledEnvelope).toMatchObject({ clipId, enabled: false });
        expect(disabledEnvelope?.points).toHaveLength(1);

        fireEvent.click(screen.getByRole('switch', { name: 'Enable gain envelope' }));

        expect(executeUserAppAction).toHaveBeenNthCalledWith(2, {
            type: 'toggleClipGainEnvelope',
            payload: { clipId, expectedEnabled: false },
        });
        expect(screen.getByRole('switch', { name: 'Disable gain envelope' })).toHaveAttribute('aria-checked', 'true');
        const enabledEnvelope = gainEnvelopeStore.value?.envelopes[clipId];
        expect(enabledEnvelope).toMatchObject({ clipId, enabled: true });
        expect(enabledEnvelope?.points).toHaveLength(1);
    });

    it('refreshes list, count, and Add breakpoint disabled state on undo/redo replay via setClipGainEnvelope', () => {
        const clipId = seedClip('clip-8779-undo-redo');
        const handlers = getArrangementHandlers();
        renderSection(clipId, 8);

        fireEvent.click(screen.getByRole('button', { name: '1 point' }));
        expect(screen.getByLabelText('Add breakpoint')).toBeEnabled();

        act(() => {
            void handlers.setClipGainEnvelope.execute({
                type: 'setClipGainEnvelope',
                payload: {
                    clipId,
                    envelope: {
                        clipId,
                        enabled: true,
                        points: [
                            { id: 'gep-start', beatOffset: 0, gainDb: 0 },
                            { id: 'gep-mid', beatOffset: 4, gainDb: -3 },
                        ],
                    },
                },
            });
        });

        expect(screen.getByRole('button', { name: '2 points' })).toBeInTheDocument();
        expect(screen.getByText('@4.0')).toBeInTheDocument();
        expect(screen.getByText('-3.0 dB')).toBeInTheDocument();
        expect(screen.getByLabelText('Add breakpoint')).toBeDisabled();

        act(() => {
            void handlers.setClipGainEnvelope.execute({
                type: 'setClipGainEnvelope',
                payload: {
                    clipId,
                    envelope: null,
                },
            });
        });

        expect(screen.getByRole('button', { name: '1 point' })).toBeInTheDocument();
        expect(screen.queryByText('@4.0')).not.toBeInTheDocument();
        expect(screen.getByLabelText('Add breakpoint')).toBeEnabled();
    });

    it('resets the envelope back to 1 point and re-enables Add breakpoint', async () => {
        const clipId = seedClip('clip-8779-reset');
        renderSection(clipId, 8);
        fireEvent.click(screen.getByRole('button', { name: '1 point' }));

        await act(async () => {
            fireEvent.click(screen.getByLabelText('Add breakpoint'));
        });
        expect(screen.getByRole('button', { name: '2 points' })).toBeInTheDocument();
        expect(screen.getByLabelText('Add breakpoint')).toBeDisabled();

        fireEvent.click(screen.getByLabelText('Reset gain envelope'));

        expect(screen.getByRole('button', { name: '1 point' })).toBeInTheDocument();
        expect(screen.queryByText('@4.0')).not.toBeInTheDocument();
        expect(screen.getByLabelText('Add breakpoint')).toBeEnabled();
    });
});
