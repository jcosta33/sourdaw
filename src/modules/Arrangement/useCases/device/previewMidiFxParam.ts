import { updateMidiFxParam } from './updateMidiFxParam';

type PreviewMidiFxParamInput = {
    trackId: string;
    fxId: string;
    paramId: string;
    value: number;
};

/** Preview a MIDI FX parameter change in AudioEngine without mutating project truth. */
export function previewMidiFxParam(input: PreviewMidiFxParamInput): boolean {
    return updateMidiFxParam({ ...input, transient: true });
}
