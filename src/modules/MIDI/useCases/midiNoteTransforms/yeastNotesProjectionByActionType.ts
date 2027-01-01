import { noNotesProjection } from './midiFxNotesProjectionByActionType';

type YeastNotesProjection = () => void;

export const yeastNotesProjectionByActionType: {
    readonly setYeastProcessorParam: YeastNotesProjection;
    readonly setYeastArpPattern: YeastNotesProjection;
    readonly setYeastProcessorBypass: YeastNotesProjection;
    readonly addYeastProcessor: YeastNotesProjection;
    readonly removeYeastProcessor: YeastNotesProjection;
    readonly reorderYeastProcessor: YeastNotesProjection;
} = {
    setYeastProcessorParam: noNotesProjection,
    setYeastArpPattern: noNotesProjection,
    setYeastProcessorBypass: noNotesProjection,
    addYeastProcessor: noNotesProjection,
    removeYeastProcessor: noNotesProjection,
    reorderYeastProcessor: noNotesProjection,
};
