import { Fragment, type ReactElement, useState } from 'react';

import { ChevronLeft, ChevronRight } from 'lucide-react';

import { Button } from '#/components/ui/button';

import { type GrandBoulePerNoteValues, createDefaultPerNoteValues } from '../../models/GrandBoulePerNoteParams';
import { GrandBoulePerNoteMap } from '../components/GrandBoulePerNoteMap';
import { GrandBoulePianoKnob } from '../components/GrandBoulePianoKnob';
import {
    PER_NOTE_DEFAULT_VELOCITY,
    PER_NOTE_GROUPS,
    PER_NOTE_KNOB_SPECS,
    PER_NOTE_NO_DAMPER_TOOLTIP,
    PER_NOTE_UNAVAILABLE_TOOLTIP,
    type PerNoteGroupSpec,
    type PerNoteKnobSpec,
    type PerNoteResultRow,
    buildPerNoteMapGeometry,
    computeAllKeysStrikes,
    computePerNoteResultRows,
} from '../helpers/grandBoulePerNoteModel';
import { PIANO_KEY_COUNT, keyHasDamper, pianoKeyNoteName } from '../helpers/grandBouleStringsModel';
import { GRAND_BOULE_PER_NOTE_AVAILABLE } from '../helpers/perNoteAvailability';

import { type GrandBoulePanelModel } from './useGrandBoulePanel';

type GrandBoulePerNoteTabProps = {
    panel: GrandBoulePanelModel;
    isVisible: boolean;
};

function resolveKnobDeadState(
    specId: PerNoteKnobSpec['id'],
    selectedKey: number,
    available: boolean
): { dead: boolean; deadTitle: string | undefined } {
    if (!available) {
        return { dead: true, deadTitle: PER_NOTE_UNAVAILABLE_TOOLTIP };
    }
    if (specId === 'damperFirmness' && !keyHasDamper(selectedKey)) {
        return { dead: true, deadTitle: PER_NOTE_NO_DAMPER_TOOLTIP };
    }
    return { dead: false, deadTitle: undefined };
}

type KeySelectorSectionProps = {
    selectedKey: number;
    available: boolean;
    hasOverrides: boolean;
    onSelectKey: (key: number) => void;
    onResetKey: () => void;
};

const KeySelectorSection = ({
    selectedKey,
    available,
    hasOverrides,
    onSelectKey,
    onResetKey,
}: KeySelectorSectionProps): ReactElement => (
    <section className="grand-boule-grp" aria-label="Key">
        <h2>Key</h2>
        <div className="grand-boule-pn-num">{pianoKeyNoteName(selectedKey)}</div>
        <div className="mt-3 -ml-2 flex items-center">
            <button
                type="button"
                className="grand-boule-pn-step"
                aria-label="Key below"
                disabled={selectedKey <= 1}
                onClick={() => onSelectKey(Math.max(1, selectedKey - 1))}
            >
                <ChevronLeft className="size-4" aria-hidden="true" />
            </button>
            <span className="w-[62px] text-center text-[12px]">{`${selectedKey} of ${PIANO_KEY_COUNT}`}</span>
            <button
                type="button"
                className="grand-boule-pn-step"
                aria-label="Key above"
                disabled={selectedKey >= PIANO_KEY_COUNT}
                onClick={() => onSelectKey(Math.min(PIANO_KEY_COUNT, selectedKey + 1))}
            >
                <ChevronRight className="size-4" aria-hidden="true" />
            </button>
        </div>
        <Button
            type="button"
            size="panel"
            className="grand-boule-pn-reset mt-2 w-[92px]"
            disabled={!available || !hasOverrides}
            onClick={onResetKey}
        >
            Reset key
        </Button>
    </section>
);

type PerNoteGroupSectionProps = {
    group: PerNoteGroupSpec;
    selectedKey: number;
    available: boolean;
    keyValues: GrandBoulePerNoteValues;
    onParamChange: (param: PerNoteKnobSpec['id'], value: number) => void;
};

const PerNoteGroupSection = ({
    group,
    selectedKey,
    available,
    keyValues,
    onParamChange,
}: PerNoteGroupSectionProps): ReactElement => (
    <section className="grand-boule-grp" aria-label={group.name}>
        <h2>{group.name}</h2>
        <div className="grand-boule-pn-ks">
            {group.knobs.map((spec) => {
                const { dead, deadTitle } = resolveKnobDeadState(spec.id, selectedKey, available);
                const value = keyValues[spec.id];
                return (
                    <GrandBoulePianoKnob
                        key={spec.id}
                        big={spec.big}
                        value={value}
                        onChange={(nextValue) => onParamChange(spec.id, nextValue)}
                        min={spec.min}
                        max={spec.max}
                        step={spec.step}
                        defaultValue={spec.defaultValue}
                        arcOrigin={1}
                        label={spec.label}
                        readout={`${value.toFixed(2)}\u00D7`}
                        arcColor={`var(${spec.tone})`}
                        dead={dead}
                        deadTitle={deadTitle}
                    />
                );
            })}
        </div>
    </section>
);

type PerNoteResultSectionProps = {
    available: boolean;
    rows: readonly PerNoteResultRow[];
};

const PerNoteResultSection = ({ available, rows }: PerNoteResultSectionProps): ReactElement => {
    const resultClass = available ? 'grand-boule-pn-cmp' : 'grand-boule-pn-cmp grand-boule-pn-cmp-off';

    return (
        <section className="grand-boule-grp" aria-label="Result">
            <div className={resultClass}>
                <h2>Result</h2>
                <span className="grand-boule-cap">As built</span>
                <span className="grand-boule-cap">{available ? 'Now' : ''}</span>
                {rows.map((row) => (
                    <Fragment key={row.label}>
                        <span className="grand-boule-cap">{row.label}</span>
                        <span className="grand-boule-cap">{row.asBuilt}</span>
                        <span className="grand-boule-val">{available ? row.now : ''}</span>
                    </Fragment>
                ))}
            </div>
        </section>
    );
};

function computePerNoteTabData(panel: GrandBoulePanelModel, selectedKey: number, available: boolean) {
    const displayVelocity = panel.lastVelocity ?? PER_NOTE_DEFAULT_VELOCITY;
    const strikes = computeAllKeysStrikes({
        velocity: displayVelocity / 127,
        stretchAmount: panel.config.stretchAmount,
        temperament: panel.temperament,
        velocityCurve: panel.parameters.velocityCurve,
        unaCorda: panel.pedals.unaCorda,
        morph: panel.morph,
        available,
        perNoteOverrides: panel.perNoteOverrides,
    });
    const mapGeometry = buildPerNoteMapGeometry({
        selectedKey,
        available,
        asBuilt: strikes.asBuilt,
        current: strikes.current,
        perNoteOverrides: panel.perNoteOverrides,
    });

    let keyOverrides: GrandBoulePerNoteValues | undefined;
    if (available) {
        keyOverrides = panel.perNoteOverrides.get(selectedKey);
    }
    const keyValues = keyOverrides ?? createDefaultPerNoteValues();
    const hasOverrides =
        keyOverrides !== undefined && PER_NOTE_KNOB_SPECS.some((spec) => keyOverrides[spec.id] !== spec.defaultValue);

    const plainChosen = strikes.asBuilt[selectedKey - 1];
    const currentChosen = strikes.current[selectedKey - 1];
    let resultRows: readonly PerNoteResultRow[] = [];
    if (plainChosen !== undefined && currentChosen !== undefined) {
        resultRows = computePerNoteResultRows({
            key: selectedKey,
            asBuilt: plainChosen,
            current: currentChosen,
            stretchAmount: panel.config.stretchAmount,
            temperament: panel.temperament,
            sustain: panel.pedals.sustain,
            sustainThreshold: panel.midiCalibration.sustainThreshold,
            damperFirmness: keyValues.damperFirmness,
        });
    }

    return { displayVelocity, mapGeometry, keyValues, hasOverrides, resultRows };
}

export const GrandBoulePerNoteTab = ({ panel, isVisible }: GrandBoulePerNoteTabProps): ReactElement | null => {
    const [selectedKey, setSelectedKey] = useState(40);

    if (!isVisible) {
        return null;
    }

    const available = GRAND_BOULE_PER_NOTE_AVAILABLE;
    const { displayVelocity, mapGeometry, keyValues, hasOverrides, resultRows } = computePerNoteTabData(
        panel,
        selectedKey,
        available
    );

    return (
        <div className="grand-boule-per-note">
            <GrandBoulePerNoteMap
                selectedKey={selectedKey}
                velocity={displayVelocity}
                available={available}
                geometry={mapGeometry}
                onSelectKey={setSelectedKey}
            />
            <div className="grand-boule-pn-hr" />
            <div className="grand-boule-pnfoot">
                <KeySelectorSection
                    selectedKey={selectedKey}
                    available={available}
                    hasOverrides={hasOverrides}
                    onSelectKey={setSelectedKey}
                    onResetKey={() => panel.actions.resetPerNote(selectedKey)}
                />
                {PER_NOTE_GROUPS.map((group) => (
                    <Fragment key={group.name}>
                        <div className="grand-boule-pn-vr" />
                        <PerNoteGroupSection
                            group={group}
                            selectedKey={selectedKey}
                            available={available}
                            keyValues={keyValues}
                            onParamChange={(param, value) => panel.actions.setPerNoteParam(selectedKey, param, value)}
                        />
                    </Fragment>
                ))}
                <div className="grand-boule-pn-vr" />
                <PerNoteResultSection available={available} rows={resultRows} />
            </div>
        </div>
    );
};
