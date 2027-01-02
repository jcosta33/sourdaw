import { type ReactElement } from 'react';

import { DawBlockedState } from '#/components/daw/DawBlockedState';

import { MidiCalibrationPanel } from '../components/MidiCalibrationPanel';
import { PerNoteEditor } from '../components/PerNoteEditor';
import { GRAND_BOULE_PER_NOTE_AVAILABLE } from '../helpers/perNoteAvailability';

import { SectionCard } from './GrandBouleSectionPrimitives';
import { type GrandBoulePanelModel } from './useGrandBoulePanel';

type SectionProps = { panel: GrandBoulePanelModel };

export const GrandBouleCalibrationSection = ({ panel }: SectionProps): ReactElement => (
    <MidiCalibrationPanel
        calibration={panel.midiCalibration}
        showHistogram={panel.editorSection === 'controller'}
        lastVelocity={panel.lastVelocity}
        onVelocityCurveExponentChange={panel.actions.setVelocityCurveExponent}
        onVelocityFloorChange={panel.actions.setVelocityFloor}
        onVelocityCeilingChange={panel.actions.setVelocityCeiling}
        onCcSmoothingMsChange={panel.actions.setCcSmoothingMs}
        onSustainThresholdChange={panel.actions.setSustainThreshold}
        onReset={panel.actions.resetMidiCalibration}
    />
);

export const GrandBoulePerNoteSection = ({ panel }: SectionProps): ReactElement => (
    <SectionCard title="Per-note" detail="Key-specific parameter editing.">
        {GRAND_BOULE_PER_NOTE_AVAILABLE ? (
            <PerNoteEditor
                perNoteOverrides={panel.perNoteOverrides}
                onParamChange={panel.actions.setPerNoteParam}
                onReset={panel.actions.resetPerNote}
            />
        ) : (
            <DawBlockedState
                compact
                eyebrow="Per-Note Voicing"
                title="Per-note voicing not yet active"
                description="Per-key overrides are captured but the piano engine does not apply them yet."
                summary="These controls return once the per-note engine path lands."
            />
        )}
    </SectionCard>
);
