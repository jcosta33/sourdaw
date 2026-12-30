import { channelPeak } from '../../engine/analyserFallbackMeter';
import { readNativeEngineMasterPeak } from '../livePlayback/readNativeEngineMasterPeak';

import { createMeterFrameReader } from './createMeterFrameReader';
import { getMasterPeakLevel } from './getMasterPeakLevel';
import { getMasterStereoAnalysers } from './getMasterStereoAnalysers';
import { getNativeMasterDisplayAnalysers } from './nativeMasterDisplayFeed';

type MasterStereoPeak = { left: number; right: number };

/** Reused by both channels, read one after the other. */
let samples = new Float32Array(0);

function readAnalyserPeak(analyser: AnalyserNode): number {
    if (samples.length !== analyser.fftSize) {
        samples = new Float32Array(analyser.fftSize);
    }
    analyser.getFloatTimeDomainData(samples);
    return channelPeak(samples);
}

/**
 * The measured level stands for the louder side, and the other side reads it times its share of the
 * louder analyser peak. Two silent analysers tell no balance, so each side reads the level.
 */
function readSide(level: number, sidePeak: number, louderPeak: number): number {
    if (sidePeak === louderPeak) {
        return level;
    }
    const share = sidePeak / louderPeak;
    // An infinite level times no share would be NaN.
    if (share === 0) {
        return 0;
    }
    return level * share;
}

/**
 * The native engine reports one number for both sides. It stands under each of them only while the
 * analysers do not hear the native output; once they do, their balance is the real one.
 */
function readUnheardNativePeak(): number {
    if (getNativeMasterDisplayAnalysers()) {
        return 0;
    }
    return readNativeEngineMasterPeak() ?? 0;
}

const readFrame = createMeterFrameReader((frameTime: DOMHighResTimeStamp | undefined): MasterStereoPeak | null => {
    const level = getMasterPeakLevel(frameTime);
    if (level === null) {
        return null;
    }
    const { left, right } = getMasterStereoAnalysers();
    const leftPeak = readAnalyserPeak(left);
    const rightPeak = readAnalyserPeak(right);
    const louderPeak = Math.max(leftPeak, rightPeak);
    const nativePeak = readUnheardNativePeak();
    return {
        left: Math.max(readSide(level, leftPeak, louderPeak), nativePeak),
        right: Math.max(readSide(level, rightPeak, louderPeak), nativePeak),
    };
});

/**
 * Linear master peak of each side, or `null` when nothing measured the output.
 *
 * {@link getMasterPeakLevel} sets the level and the analysers set only the balance: they hold the last
 * few milliseconds, so their own peaks would miss a transient. Omit frameTime for an immediate read; UI
 * consumers pass their scheduler's RAF timestamp.
 */
export function getMasterStereoPeak(frameTime?: DOMHighResTimeStamp): MasterStereoPeak | null {
    return readFrame(frameTime, frameTime);
}
