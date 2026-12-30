import { type BacteriaConvolutionIr } from '../../models/BacteriaPatch';

import { chooseBacteriaValueWithAudio } from './chooseBacteriaValueWithAudio';

/**
 * Choose the built-in body one band's Body stage convolves with, or none. A band
 * that has never had a body stores nothing, which means no body.
 */
export function chooseBacteriaBodyWithAudio(deviceId: string, bandIndex: number, body: BacteriaConvolutionIr): void {
    void chooseBacteriaValueWithAudio(deviceId, { bandIndex, key: 'convolutionIr', value: body });
}
