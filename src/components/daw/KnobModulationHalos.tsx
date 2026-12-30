import { type ReactElement } from 'react';

export type ModulationHalo = {
    id: string;
    /** Fraction of full sweep (-1 to +1) representing modulation depth */
    amount: number;
    /** CSS color string for this modulation source */
    color: string;
    /** Current source output, used for emphasis without hiding its mapped range at zero. */
    activity?: number;
    preview?: boolean;
};

type KnobModulationHalosProps = {
    modulations: ModulationHalo[] | undefined;
    /** Where the value stands on the sweep, in degrees from its start. */
    arcAngleDeg: number;
};

/** R-C1: Modulation halo arcs around a knob's dial, one layer per connected modulator. */
export const KnobModulationHalos = ({ modulations, arcAngleDeg }: KnobModulationHalosProps): ReactElement | null => {
    if (!modulations) {
        return null;
    }

    return (
        <>
            {modulations.map((mod, index) => {
                const sweepDeg = Math.min(270, Math.abs(mod.amount * 270));
                const rangeStart = mod.amount >= 0 ? arcAngleDeg : arcAngleDeg - sweepDeg;
                const rangeEnd = mod.amount >= 0 ? arcAngleDeg + sweepDeg : arcAngleDeg;
                const lo = Math.max(0, Math.min(270, rangeStart));
                const hi = Math.max(0, Math.min(270, rangeEnd));
                const haloBg = `conic-gradient(from 225deg, transparent 0deg, transparent ${lo}deg, ${mod.color} ${lo}deg, ${mod.color} ${hi}deg, transparent ${hi}deg)`;
                return (
                    <div
                        key={mod.id}
                        data-modulation-halo={mod.id}
                        data-preview={mod.preview || undefined}
                        className="absolute rounded-full pointer-events-none"
                        style={{
                            inset: -(index + 1) * 5,
                            background: haloBg,
                            mask: 'radial-gradient(circle, transparent 63%, black 66%, black 70%, transparent 73%)',
                            WebkitMask:
                                'radial-gradient(circle, transparent 63%, black 66%, black 70%, transparent 73%)',
                            opacity: mod.preview ? 0.65 : 0.65 + 0.3 * Math.abs(mod.activity ?? 0),
                        }}
                    />
                );
            })}
        </>
    );
};
