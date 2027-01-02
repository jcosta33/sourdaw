import { describe, expect, it } from 'vitest';

import {
    type GrandBouleMidiCalibration,
    createDefaultMidiCalibration,
} from '../../../models/GrandBouleMidiCalibration';
import { shapeNormalisedGrandBouleVelocity } from '../../../useCases/shapeNormalisedGrandBouleVelocity';
import {
    CONTROLLER_SVG_HEIGHT,
    CONTROLLER_SVG_WIDTH,
    VELOCITY_HISTOGRAM_BINS,
    VELOCITY_HISTOGRAM_MAX_SAMPLES,
    VelocitySampleRing,
    buildPedalCurveGeometry,
    buildVelocityCurveGeometry,
    invertCalibrationVelocity,
    shapeCalibrationVelocity,
} from '../grandBouleControllerModel';

describe('grandBouleControllerModel', () => {
    it('matches shapeNormalisedGrandBouleVelocity across curves, floors, and ceilings', () => {
        const calibrations: readonly GrandBouleMidiCalibration[] = [
            createDefaultMidiCalibration(),
            {
                velocityCurveExponent: 0.5,
                velocityFloor: 0.12,
                velocityCeiling: 0.88,
                ccSmoothingMs: 5,
                sustainThreshold: 0.15,
            },
            {
                velocityCurveExponent: 1.85,
                velocityFloor: 0.08,
                velocityCeiling: 0.96,
                ccSmoothingMs: 12,
                sustainThreshold: 0.25,
            },
        ];

        for (const calibration of calibrations) {
            for (const velocity of [-0.25, 0, 0.15, 0.5, 0.82, 1, 1.4]) {
                expect(shapeCalibrationVelocity(velocity, calibration)).toBeCloseTo(
                    shapeNormalisedGrandBouleVelocity(velocity, calibration),
                    12
                );
            }
        }
    });

    it('inverts calibration velocity cleanly and clamps out-of-range outputs without NaN', () => {
        const calibration: GrandBouleMidiCalibration = {
            velocityCurveExponent: 1.3,
            velocityFloor: 0.1,
            velocityCeiling: 0.9,
            ccSmoothingMs: 5,
            sustainThreshold: 0.15,
        };

        const roundTrip = invertCalibrationVelocity(0.5, calibration);
        expect(roundTrip.input).toBeGreaterThan(0);
        expect(roundTrip.input).toBeLessThan(1);
        expect(roundTrip.output).toBeCloseTo(0.5, 6);

        const belowFloor = invertCalibrationVelocity(0.02, calibration);
        expect(belowFloor.input).toBe(0);
        expect(belowFloor.output).toBeCloseTo(0.1, 6);

        const aboveCeiling = invertCalibrationVelocity(0.99, calibration);
        expect(aboveCeiling.input).toBe(1);
        expect(aboveCeiling.output).toBeCloseTo(0.9, 6);

        const flatRange = invertCalibrationVelocity(0.5, {
            ...calibration,
            velocityFloor: 0.5,
            velocityCeiling: 0.5,
        });
        expect(Number.isNaN(flatRange.input)).toBe(false);
        expect(Number.isNaN(flatRange.output)).toBe(false);
    });

    it('buckets 16 velocity bins, keeps consecutive identical notes, caps at 128, and clears', () => {
        const ring = new VelocitySampleRing();
        expect(ring.snapshot()).toEqual({
            bins: Array.from({ length: VELOCITY_HISTOGRAM_BINS }, () => 0),
            count: 0,
        });

        ring.push(0);
        ring.push(7);
        ring.push(84);
        ring.push(84);
        ring.push(127);

        const afterFive = ring.snapshot();
        expect(afterFive.count).toBe(5);
        expect(afterFive.bins[0]).toBe(2);
        expect(afterFive.bins[10]).toBe(2);
        expect(afterFive.bins[15]).toBe(1);

        for (let index = 0; index < VELOCITY_HISTOGRAM_MAX_SAMPLES + 20; index += 1) {
            ring.push(64);
        }
        const saturated = ring.snapshot();
        expect(saturated.count).toBe(VELOCITY_HISTOGRAM_MAX_SAMPLES);
        expect(saturated.bins[8]).toBe(VELOCITY_HISTOGRAM_MAX_SAMPLES);

        ring.clear();
        expect(ring.snapshot().count).toBe(0);
        expect(ring.snapshot().bins[8]).toBe(0);
    });

    it('builds velocity curve geometry with active histogram bar and crosshair', () => {
        expect(CONTROLLER_SVG_WIDTH).toBe(572);
        expect(CONTROLLER_SVG_HEIGHT).toBe(400);

        const calibration: GrandBouleMidiCalibration = {
            velocityCurveExponent: 1.3,
            velocityFloor: 0.08,
            velocityCeiling: 0.96,
            ccSmoothingMs: 5,
            sustainThreshold: 0.15,
        };
        const empty = buildVelocityCurveGeometry({
            calibration,
            bins: Array.from({ length: VELOCITY_HISTOGRAM_BINS }, () => 0),
            lastVelocity: null,
        });
        expect(empty.bars).toHaveLength(0);
        expect(empty.crosshair).toBeNull();
        expect(empty.curvePath.startsWith('M44.00 ')).toBe(true);
        expect(empty.yTicks.map((tick) => tick.label)).toEqual(['0', '64', '127']);
        expect(empty.xTicks.map((tick) => tick.label)).toEqual(['0', 'Played', '127']);

        const bins = Array.from({ length: VELOCITY_HISTOGRAM_BINS }, () => 0);
        bins[10] = 6;
        bins[4] = 3;
        const active = buildVelocityCurveGeometry({ calibration, bins, lastVelocity: 84 });
        expect(active.bars).toHaveLength(2);
        expect(active.bars.find((bar) => bar.binIndex === 10)?.active).toBe(true);
        expect(active.bars.find((bar) => bar.binIndex === 4)?.active).toBe(false);
        expect(active.crosshair).not.toBeNull();
    });

    it('builds pedal curve geometry matching 76% sustain and edge label flips', () => {
        const mockup = buildPedalCurveGeometry({ sustain: 0.76, sustainThreshold: 0.15 });
        expect(mockup.pedalPercent).toBe(76);
        expect(mockup.liftedPercent).toBe(95);
        expect(mockup.pedalLabel.anchor).toBe('start');
        expect(mockup.pedalLabel.x).toBeGreaterThan(mockup.dotX);
        expect(mockup.pedalLabel.y).toBeGreaterThan(mockup.dotY);
        expect(mockup.yTicks.map((tick) => tick.label)).toEqual(['0%', '50%', '100%']);
        expect(mockup.xTicks.map((tick) => tick.label)).toEqual(['0%', '50%', '100%']);

        const nearFull = buildPedalCurveGeometry({ sustain: 0.95, sustainThreshold: 0.15 });
        expect(nearFull.pedalLabel.anchor).toBe('end');
        expect(nearFull.pedalLabel.x).toBeLessThan(nearFull.dotX);
        expect(nearFull.pedalLabel.y).toBeGreaterThan(nearFull.dotY);

        const nearZero = buildPedalCurveGeometry({ sustain: 0.05, sustainThreshold: 0.15 });
        expect(nearZero.pedalLabel.anchor).toBe('start');
        expect(nearZero.pedalLabel.x).toBeGreaterThan(nearZero.dotX);
        expect(nearZero.pedalLabel.y).toBeLessThanOrEqual(nearZero.liftStartsY - 14);
    });
});
