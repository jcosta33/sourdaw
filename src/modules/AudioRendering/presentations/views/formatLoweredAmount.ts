/** How far a file was turned down, from the gain (below 1) that was applied to it. */
export const formatLoweredAmount = (gain: number): string => {
    const decibels = (-20 * Math.log10(gain)).toFixed(1);
    if (decibels === '0.0') {
        return 'less than 0.1 dB';
    }
    return `${decibels} dB`;
};
