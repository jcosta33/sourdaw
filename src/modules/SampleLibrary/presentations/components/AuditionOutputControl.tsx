import { type ReactElement, useId } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';

const REASONS = {
    native: 'Cue is unavailable while native playback owns the output.',
    stereo: 'Cue needs an output with at least four channels.',
    unavailable: 'Cue output is unavailable.',
    available: undefined,
};

type AuditionOutputControlProps = {
    output: 'main' | 'cue';
    availability: 'available' | 'stereo' | 'native' | 'unavailable';
    onChange: (destination: 'main' | 'cue') => void;
};

export function AuditionOutputControl({ output, availability, onChange }: AuditionOutputControlProps): ReactElement {
    const outputId = useId();
    const helpId = useId();
    const reason = REASONS[availability];
    return (
        <>
            <label className="flex items-center gap-1.5" htmlFor={outputId}>
                Audition output
                <DawCompactSelect
                    id={outputId}
                    value={output}
                    aria-describedby={reason ? helpId : undefined}
                    onChange={(event) => {
                        const destination = event.currentTarget.value === 'cue' ? 'cue' : 'main';
                        onChange(destination);
                    }}
                >
                    <option value="main">Main 1/2</option>
                    <option value="cue" disabled={availability !== 'available'}>
                        Cue 3/4
                    </option>
                </DawCompactSelect>
            </label>
            {reason ? <p id={helpId}>{reason}</p> : null}
        </>
    );
}
