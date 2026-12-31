/** Forward and inverse coordinates for a clip's controller and pitch-bend lanes. */
export function clipControlPointCoordinates(beatWidth: number, floor: number) {
    return {
        beatToX: (beat: number): number => (beat - floor) * beatWidth + 8,
        xToBeat: (x: number): number => Math.max(floor, (x - 8) / beatWidth + floor),
    };
}
