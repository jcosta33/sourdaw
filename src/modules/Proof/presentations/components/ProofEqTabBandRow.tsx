import { type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

import { type ProofPatch } from '../../models/ProofPatch';
import {
    EQ_BAND_NAMES,
    EQ_CHANNEL_LABELS,
    EQ_TYPE_LABELS,
    eqBandUsesGain,
    formatEqGain,
    formatEqShortHz,
} from '../helpers/proofEqResponseMath';

export type ProofEqTabBandRowProps = {
    eqBands: ProofPatch['eqBands'];
    selectedBandIndex: number;
    onSelectBand: (bandIndex: number) => void;
    onToggleBand: (bandIndex: number) => void;
};

/** 8-band bottom selector strip with per-band lamp switches and two-line parameter readouts. */
export const ProofEqTabBandRow = ({
    eqBands,
    selectedBandIndex,
    onSelectBand,
    onToggleBand,
}: ProofEqTabBandRowProps): ReactElement => (
    <div className="proof-eq-bands" role="list" aria-label="Bands">
        {eqBands.map((band, bandIndex) => {
            const name = EQ_BAND_NAMES[bandIndex] ?? `Band ${bandIndex + 1}`;
            const isSelected = bandIndex === selectedBandIndex;
            const usesGain = eqBandUsesGain(band.type);
            const typeLabel = EQ_TYPE_LABELS[band.type] ?? 'Peak';
            const channelLabel = EQ_CHANNEL_LABELS[band.channel] ?? 'L/R';
            const gainLabel = formatEqGain(band.gain, true);

            return (
                <div
                    key={name}
                    role="listitem"
                    className={cn('proof-eq-band-cell', isSelected && 'proof-eq-band-now')}
                    aria-current={isSelected ? 'true' : undefined}
                >
                    <button
                        type="button"
                        className="proof-eq-band-key"
                        aria-pressed={band.enabled}
                        aria-label={`EQ ${name} band`}
                        onClick={() => onToggleBand(bandIndex)}
                    >
                        <span className="proof-lamp" aria-hidden="true" />
                        <span>{`${bandIndex + 1} ${name}`}</span>
                    </button>
                    <button
                        type="button"
                        className="proof-eq-band-select"
                        aria-label={`Select ${bandIndex + 1} ${name} band`}
                        aria-pressed={isSelected}
                        onClick={() => onSelectBand(bandIndex)}
                    >
                        <span className="proof-eq-band-row proof-eq-band-row-primary">
                            <span>{formatEqShortHz(band.freq)}</span>
                            <span title={usesGain ? undefined : 'High-pass and low-pass have no gain'}>
                                {usesGain ? gainLabel : ''}
                            </span>
                            <span>{`Q ${band.q.toFixed(1)}`}</span>
                        </span>
                        <span className="proof-eq-band-row proof-eq-band-row-secondary">
                            <span>{typeLabel}</span>
                            <span>{channelLabel}</span>
                        </span>
                    </button>
                </div>
            );
        })}
    </div>
);
