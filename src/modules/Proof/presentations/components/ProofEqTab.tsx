import { type ReactElement, useState } from 'react';

import { type GestureAuthority } from '#/components/daw/RotaryKnob';
import { cn } from '#/utils/Styles/cn';

import { type ProofPatch, type ProofPatchEdit } from '../../models/ProofPatch';

import { ProofEqTabBandRow } from './ProofEqTabBandRow';
import { ProofEqTabInspector } from './ProofEqTabInspector';
import { ProofEqTabPicture } from './ProofEqTabPicture';

export type ProofEqTabProps = {
    patch: ProofPatch;
    hasAlert: boolean;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onPatchChange: (edit: ProofPatchEdit) => void;
};

const EQ_PICTURE_WIDTH = 880;
const EQ_PICTURE_HEIGHT = 420;
const EQ_PICTURE_ALERT_HEIGHT = 392;

/** Proof's redesigned EQ tab: interactive 8-band M/S curve, band selector row, and band inspector. */
export const ProofEqTab = ({
    patch,
    hasAlert,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: ProofEqTabProps): ReactElement => {
    // Panel-local selection defaults to 3 Low-Mid (index 2) and is never persisted.
    const [selectedBandIndex, setSelectedBandIndex] = useState(2);

    const toggleBand = (bandIndex: number): void => {
        const current = patch.eqBands[bandIndex];
        if (!current) {
            return;
        }
        const nextBands = patch.eqBands.map((band, idx) =>
            idx === bandIndex ? { ...band, enabled: !band.enabled } : band
        );
        onPatchChange({
            key: 'eqBands',
            value: nextBands,
            changedParams: [{ bandIndex, field: 'enabled' }],
            isTransient: false,
        });
    };

    const pictureHeight = hasAlert ? EQ_PICTURE_ALERT_HEIGHT : EQ_PICTURE_HEIGHT;

    return (
        <div className={cn('proof-tab-main', patch.eqBypassed && 'proof-tab-off')}>
            <div className="proof-eq">
                <div className="proof-eq-left">
                    <ProofEqTabPicture
                        patch={patch}
                        selectedBandIndex={selectedBandIndex}
                        width={EQ_PICTURE_WIDTH}
                        height={pictureHeight}
                        gestureOwner={gestureOwner}
                        gestureAuthority={gestureAuthority}
                        onPatchChange={onPatchChange}
                        onSelectBand={setSelectedBandIndex}
                    />
                    <ProofEqTabBandRow
                        eqBands={patch.eqBands}
                        selectedBandIndex={selectedBandIndex}
                        onSelectBand={setSelectedBandIndex}
                        onToggleBand={toggleBand}
                    />
                </div>
                <div className="proof-vr proof-eq-vr" aria-hidden="true" />
                <ProofEqTabInspector
                    patch={patch}
                    selectedBandIndex={selectedBandIndex}
                    gestureOwner={gestureOwner}
                    gestureAuthority={gestureAuthority}
                    onPatchChange={onPatchChange}
                />
            </div>
        </div>
    );
};
