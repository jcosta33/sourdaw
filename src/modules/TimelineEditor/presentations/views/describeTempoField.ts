import { type TempoEditorState } from '../hooks/useTempoEditorState';

type TempoFieldText = {
    /** The tooltip, and the field's description while a map governs or a lock holds. */
    hint: string;
    description: string;
    /** Visible beside the field: the tooltip is hover-only, so touch and keyboard users never see it. */
    lockBadge: string | null;
    /**
     * Announced while the lock holds, and only then. Deliberately not a copy of `hint`: a status
     * message names the control and the transition. Clearing it does not announce.
     */
    status: string;
};

const LOCKS = {
    'tempo-ramp': {
        hint: 'The playhead is inside a tempo ramp. Edit its end points in the tempo map.',
        lockBadge: 'Ramp',
        status: 'Tempo field locked: the playhead is inside a tempo ramp.',
    },
    'no-transport-state': {
        hint: 'The transport state has not loaded yet.',
        lockBadge: 'Loading',
        status: 'Tempo field locked: the transport state has not loaded yet.',
    },
};

export function describeTempoField(tempoField: TempoEditorState['tempoField']): TempoFieldText {
    if (tempoField.lockReason !== null) {
        const lock = LOCKS[tempoField.lockReason];
        return { ...lock, description: lock.hint };
    }
    if (tempoField.governedByMap) {
        const hint = 'Tempo at the playhead. Editing changes the tempo-map event that governs it.';
        return { hint, description: hint, lockBadge: null, status: '' };
    }
    return {
        hint: 'Drag up/down to adjust, type a number, arrows to step, double-click to reset, Shift for fine.',
        description: '',
        lockBadge: null,
        status: '',
    };
}
