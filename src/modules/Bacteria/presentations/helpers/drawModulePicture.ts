import { drawBody } from './bodyPicture';
import { drawDrive } from './drivePicture';
import { drawFilter } from './filterPicture';
import { drawGranular } from './granularPicture';
import { drawLofi } from './lofiPicture';
import { drawChorus, drawFreqShift, drawPhaser, drawSpectral } from './movementPictures';
import { type PictureInput, type PictureShape } from './picturePath';

export type BacteriaModuleId =
    | 'distortion'
    | 'filter'
    | 'chorus'
    | 'phaser'
    | 'granular'
    | 'spectral'
    | 'freqShift'
    | 'lofi'
    | 'convolution';

const PICTURES: Record<BacteriaModuleId, (input: PictureInput) => PictureShape[]> = {
    distortion: drawDrive,
    filter: drawFilter,
    chorus: drawChorus,
    phaser: drawPhaser,
    granular: drawGranular,
    spectral: drawSpectral,
    freqShift: drawFreqShift,
    lofi: drawLofi,
    convolution: drawBody,
};

/** What one module of a band does with its saved values, as paths inside a `width` by `height` box. */
export const drawModulePicture = (moduleId: BacteriaModuleId, input: PictureInput): PictureShape[] =>
    PICTURES[moduleId](input);
