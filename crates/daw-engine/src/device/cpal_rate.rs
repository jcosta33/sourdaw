use super::{collect_supported_sample_rates, select_supported_sample_rate, InputOpenRefusal};
use crate::engine_events::StreamErrorKind;
use cpal::traits::DeviceTrait;

fn select_f32_config_for_rate(
    f32_configs: &[cpal::SupportedStreamConfigRange],
    preferred_channels: cpal::ChannelCount,
    target_rate: u32,
) -> Option<cpal::SupportedStreamConfig> {
    f32_configs
        .iter()
        .filter(|cfg| cfg.min_sample_rate() <= target_rate && target_rate <= cfg.max_sample_rate())
        .find(|cfg| cfg.channels() == preferred_channels)
        .or_else(|| {
            f32_configs.iter().find(|cfg| {
                cfg.min_sample_rate() <= target_rate && target_rate <= cfg.max_sample_rate()
            })
        })
        .map(|range| range.with_sample_rate(target_rate))
}

pub(super) fn select_cpal_output_config(
    device: &cpal::Device,
    default_config: cpal::SupportedStreamConfig,
    preferred_sample_rate: Option<u32>,
) -> (cpal::SupportedStreamConfig, Vec<u32>) {
    let f32_configs: Vec<cpal::SupportedStreamConfigRange> = device
        .supported_output_configs()
        .ok()
        .into_iter()
        .flatten()
        .filter(|cfg| cfg.sample_format() == cpal::SampleFormat::F32)
        .collect();
    let f32_ranges: Vec<(u32, u32)> = f32_configs
        .iter()
        .map(|cfg| (cfg.min_sample_rate(), cfg.max_sample_rate()))
        .collect();
    let supported_sample_rates =
        collect_supported_sample_rates(&f32_ranges, Some(default_config.sample_rate()));
    let target_rate =
        select_supported_sample_rate(preferred_sample_rate, &supported_sample_rates).filter(
            |&rate| {
                rate != default_config.sample_rate()
                    || default_config.sample_format() != cpal::SampleFormat::F32
            },
        );
    let config = target_rate
        .and_then(|rate| {
            select_f32_config_for_rate(&f32_configs, default_config.channels(), rate)
        })
        .unwrap_or(default_config);
    (config, supported_sample_rates)
}

pub(super) fn select_cpal_input_config(
    device: &cpal::Device,
    engine_sample_rate: f32,
) -> Result<cpal::SupportedStreamConfig, InputOpenRefusal> {
    let default_config = device
        .default_input_config()
        .map_err(|error| InputOpenRefusal::Backend(StreamErrorKind::from(&error)))?;
    if !engine_sample_rate.is_finite() || engine_sample_rate <= 0.0 {
        return Ok(default_config);
    }
    let target_rate = engine_sample_rate.round() as u32;
    if default_config.sample_rate() == target_rate
        && default_config.sample_format() == cpal::SampleFormat::F32
    {
        return Ok(default_config);
    }
    let f32_configs: Vec<cpal::SupportedStreamConfigRange> = device
        .supported_input_configs()
        .ok()
        .into_iter()
        .flatten()
        .filter(|cfg| cfg.sample_format() == cpal::SampleFormat::F32)
        .collect();
    Ok(
        select_f32_config_for_rate(&f32_configs, default_config.channels(), target_rate)
            .unwrap_or(default_config),
    )
}
