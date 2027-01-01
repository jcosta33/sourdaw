import { bodyResponse } from './bodyResponse';
import { type PictureInput, type PictureShape } from './picturePath';

export const drawBody = ({ band, width, height }: PictureInput): PictureShape[] => {
    const middle = height / 2;
    if (band.convolutionIr === '') {
        return [{ role: 'line', d: `M0 ${middle}H${width}` }];
    }

    const response = bodyResponse(band.convolutionIr);
    const columns = Math.floor(width);
    const ends = Array.from({ length: columns }, (_, column) => {
        const from = Math.floor((column * response.length) / columns);
        const to = Math.floor(((column + 1) * response.length) / columns);
        const samples = response.subarray(from, to);
        return { low: Math.min(...samples), high: Math.max(...samples) };
    });
    const most = Math.max(1e-9, ...ends.map(({ low, high }) => Math.max(-low, high)));
    const yOf = (sample: number): number => middle - (sample / most) * middle * 0.94;

    const bars = ends.map(({ low, high }, column) => {
        const x = (((column + 0.5) * width) / columns).toFixed(2);
        // Half a unit more, so that a column the response barely moves in still shows.
        const bottom = Math.min(height, yOf(low) + 0.5);
        return `M${x} ${yOf(high).toFixed(1)}V${bottom.toFixed(1)}`;
    });
    return [{ role: 'line', d: bars.join('') }];
};
