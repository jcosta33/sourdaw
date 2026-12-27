use daw_dsp::primitives::time_stretch::{OutputDurationRatio, PlaybackRateRatio, RatioError};

#[test]
fn canonical_rate_is_source_span_over_output_span() -> Result<(), RatioError> {
    let source_seconds = 8.0;
    for (output_seconds, expected_rate) in [(4.0, 2.0), (16.0, 0.5)] {
        let rate = PlaybackRateRatio::new(source_seconds / output_seconds)?;
        assert_eq!(rate.get(), expected_rate);
        assert_eq!(
            source_seconds * rate.output_duration_ratio().get(),
            output_seconds
        );
    }
    Ok(())
}

#[test]
fn each_typed_adapter_inverts_once() -> Result<(), RatioError> {
    for (rate, duration) in [(2.0, 0.5), (0.5, 2.0), (1.25, 0.8)] {
        let actual_duration = PlaybackRateRatio::new(rate)?.output_duration_ratio();
        let actual_rate = OutputDurationRatio::new(duration)?.playback_rate_ratio();
        assert!((actual_duration.get() - duration).abs() < 1e-15);
        assert!((actual_rate.get() - rate).abs() < 1e-15);
    }
    Ok(())
}

#[test]
fn both_typed_adapter_round_trips_preserve_exact_and_non_power_of_two_values(
) -> Result<(), RatioError> {
    for value in [2.0, 0.5, 1.25, 0.8] {
        let rate = PlaybackRateRatio::new(value)?;
        let duration = OutputDurationRatio::new(value)?;
        assert!((rate.output_duration_ratio().playback_rate_ratio().get() - value).abs() < 1e-15);
        assert!(
            (duration.playback_rate_ratio().output_duration_ratio().get() - value).abs() < 1e-15
        );
    }
    Ok(())
}

#[test]
fn both_constructors_accept_the_inclusive_bounds() {
    for value in [0.25, 4.0] {
        assert_eq!(
            PlaybackRateRatio::new(value).map(PlaybackRateRatio::get),
            Ok(value)
        );
        assert_eq!(
            OutputDurationRatio::new(value).map(OutputDurationRatio::get),
            Ok(value)
        );
    }
}

fn assert_refusal(value: f64, error: RatioError) {
    for actual in [
        PlaybackRateRatio::new(value).map(PlaybackRateRatio::get),
        OutputDurationRatio::new(value).map(OutputDurationRatio::get),
    ] {
        match (actual, error) {
            (
                Err(RatioError::NonFinite { value: actual }),
                RatioError::NonFinite { value: expected },
            ) => {
                assert_eq!(actual.to_bits(), expected.to_bits());
            }
            (actual, expected) => assert_eq!(actual, Err(expected)),
        }
    }
}

#[test]
fn both_constructors_refuse_nonfinite_values_with_the_original_payload() {
    for value in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
        assert_refusal(value, RatioError::NonFinite { value });
    }
}

#[test]
fn both_constructors_refuse_nonpositive_values() {
    for value in [0.0, -1.0] {
        assert_refusal(value, RatioError::NotPositive { value });
    }
}

#[test]
fn both_constructors_refuse_values_immediately_outside_the_range() {
    for value in [
        f64::from_bits(0.25_f64.to_bits() - 1),
        f64::from_bits(4.0_f64.to_bits() + 1),
    ] {
        assert_refusal(
            value,
            RatioError::OutsideCanonicalRange {
                value,
                min: 0.25,
                max: 4.0,
            },
        );
    }
}
