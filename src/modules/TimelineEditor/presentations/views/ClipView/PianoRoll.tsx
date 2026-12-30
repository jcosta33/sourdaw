import { type ReactElement } from 'react';

import { PianoRollView } from './pianoRoll/PianoRollView';
import { type PianoRollProps, usePianoRollViewSurface } from './pianoRoll/usePianoRollViewSurface';

export const PianoRoll = (props: PianoRollProps): ReactElement => {
    const surface = usePianoRollViewSurface(props);
    return <PianoRollView surface={surface} />;
};
