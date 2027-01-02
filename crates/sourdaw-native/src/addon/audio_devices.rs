use napi::bindgen_prelude::*;
use napi_derive::napi;
use serde_json::Value;

use crate::commands;
use crate::commands::engine_lifecycle::RequestedAudioDeviceDto;

use super::{json, SourdawNative};

fn parse_requested_device(device: Option<Value>) -> Result<Option<RequestedAudioDeviceDto>> {
    match device {
        None | Some(Value::Null) => Ok(None),
        Some(value) => serde_json::from_value(value)
            .map(Some)
            .map_err(|error| Error::from_reason(error.to_string())),
    }
}

#[napi]
impl SourdawNative {
    #[napi]
    pub fn list_audio_devices(&self) -> Result<Value> {
        json(commands::engine_lifecycle::list_audio_devices())
    }

    #[napi]
    pub fn get_audio_device_status(&self) -> Result<Value> {
        json(commands::engine_lifecycle::get_audio_device_status(
            &self.singletons.app_state,
        ))
    }

    #[napi]
    pub fn get_audio_buffer_status(&self) -> Result<Value> {
        json(commands::engine_lifecycle::get_audio_buffer_status(
            &self.singletons.app_state,
        ))
    }

    #[napi]
    pub async fn set_preferred_buffer_frames(
        &self,
        requested_buffer_frames: Option<u32>,
    ) -> Result<Value> {
        let windows = self.window_host();
        json(
            commands::engine_lifecycle::set_preferred_buffer_frames(
                requested_buffer_frames.map(|frames| frames as usize),
                &self.singletons.app_state,
                &self.singletons.crumbs,
                windows.as_ref(),
            )
            .await,
        )
    }

    #[napi]
    pub async fn set_preferred_output_device(&self, device: Option<Value>) -> Result<Value> {
        let parsed = parse_requested_device(device)?;
        let windows = self.window_host();
        json(
            commands::engine_lifecycle::set_preferred_output_device(
                parsed,
                &self.singletons.app_state,
                &self.singletons.crumbs,
                windows.as_ref(),
            )
            .await,
        )
    }

    #[napi]
    pub async fn set_preferred_input_device(&self, device: Option<Value>) -> Result<Value> {
        let parsed = parse_requested_device(device)?;
        let windows = self.window_host();
        json(
            commands::engine_lifecycle::set_preferred_input_device(
                parsed,
                &self.singletons.app_state,
                &self.singletons.crumbs,
                windows.as_ref(),
            )
            .await,
        )
    }

    #[napi]
    pub async fn set_preferred_sample_rate(
        &self,
        requested_sample_rate: Option<u32>,
    ) -> Result<Value> {
        let windows = self.window_host();
        json(
            commands::engine_lifecycle::set_preferred_sample_rate(
                requested_sample_rate,
                &self.singletons.app_state,
                &self.singletons.crumbs,
                windows.as_ref(),
            )
            .await,
        )
    }
}
