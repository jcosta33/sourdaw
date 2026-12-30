import { channelPeak } from '../../engine/analyserFallbackMeter';
import { getMasterStereoTap } from '../../repositories/webAudioEngine/getMasterStereoTap';
import { readNativeEngineMasterPeak } from '../livePlayback/readNativeEngineMasterPeak';

import { createMeterFrameReader } from './createMeterFrameReader';
import { getMasterPeakLevel } from './getMasterPeakLevel';
import { hasRecentNativeMasterPcm } from './hasRecentNativeMasterPcm';
import { getNativeMasterDisplayAnalysers } from './nativeMasterDisplayFeed';
import { readAudioEngine } from './readAudioEngine';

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

/** The display's own tap on whatever carries the mix: the analysis bus while native sounds. */
function readDisplayTap(): ReturnType<typeof getMasterStereoTap> {
    const composite = getNativeMasterDisplayAnalysers();
    if (composite) {
        return getMasterStereoTap(composite.context, composite.analysisBus);
    }
    const engine = readAudioEngine();
    return getMasterStereoTap(engine.context, engine.masterAnalyser);
}

/**
 * The native engine reports one number for both sides. It stands under each of them until native PCM
 * has lately reached the analysers; from then on their balance is the real one.
 */
function readUnheardNativePeak(): number {
    if (hasRecentNativeMasterPcm()) {
        return 0;
    }
    return readNativeEngineMasterPeak() ?? 0;
}

const readFrame = createMeterFrameReader((frameTime: DOMHighResTimeStamp | undefined): MasterStereoPeak | null => {
    const level = getMasterPeakLevel(frameTime);
    if (level === null) {
        return null;
    }
    const { left, right } = readDisplayTap();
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
 * {@link getMasterPeakLevel} sets the level, and a display-only tap sets only the balance, so both
 * sides stay on the master meter's own scale. Omit frameTime for an immediate read; UI consumers pass
 * their scheduler's RAF timestamp.
 */
export function getMasterStereoPeak(frameTime?: DOMHighResTimeStamp): MasterStereoPeak | null {
    return readFrame(frameTime, frameTime);
}
