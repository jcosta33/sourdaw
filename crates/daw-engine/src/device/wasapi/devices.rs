use super::backend::{ComCause, WasapiOutputError};
use super::policy::{self, SharedEnginePeriods};
use crate::device::{
    collect_supported_sample_rates, sort_device_descriptors, AudioDeviceDescriptor,
    BufferSizeRange, RequestedAudioDevice,
};
use windows::core::{Interface, GUID, PCWSTR};
use windows::Win32::Foundation::{PROPERTYKEY, RPC_E_CHANGED_MODE};
use windows::Win32::Media::Audio::{
    eConsole, eRender, EDataFlow, IAudioClient, IAudioClient3, IMMDevice, IMMDeviceEnumerator,
    MMDeviceEnumerator, DEVICE_STATE_ACTIVE,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
    COINIT_MULTITHREADED, STGM_READ,
};

const PKEY_DEVICE_FRIENDLY_NAME: PROPERTYKEY = PROPERTYKEY {
    fmtid: GUID::from_u128(0xa45c254e_df1c_4efd_8020_67d146a850e0),
    pid: 14,
};

struct ComEnumerationGuard {
    should_uninitialize: bool,
}

impl ComEnumerationGuard {
    fn initialize() -> Result<Self, ()> {
        // SAFETY: reserved is `None` per COM contract; `CoUninitialize` is
        // called on Drop only when this guard initialized COM (`S_OK` / `S_FALSE`).
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        if hr.is_ok() {
            return Ok(Self {
                should_uninitialize: true,
            });
        }
        if hr == RPC_E_CHANGED_MODE {
            return Ok(Self {
                should_uninitialize: false,
            });
        }
        Err(())
    }
}

impl Drop for ComEnumerationGuard {
    fn drop(&mut self) {
        if self.should_uninitialize {
            // SAFETY: balances `CoInitializeEx` on the same thread.
            unsafe { CoUninitialize() };
        }
    }
}

pub(super) fn read_device_id(device: &IMMDevice) -> Option<String> {
    // SAFETY: `device` is a live `IMMDevice`; `GetId` allocates a CoTaskMem
    // wide string freed below.
    let pwstr = unsafe { device.GetId() }.ok()?;
    // SAFETY: `pwstr` is valid NUL-terminated UTF-16 returned by `GetId`.
    let id = unsafe { pwstr.to_string() }.ok().filter(|s| !s.is_empty());
    // SAFETY: `pwstr` was allocated by COM task allocator.
    unsafe { CoTaskMemFree(Some(pwstr.0.cast())) };
    id
}

pub(super) fn read_device_name(device: &IMMDevice) -> Option<String> {
    // SAFETY: `device` is a live `IMMDevice` on a COM-initialized thread.
    let store = unsafe { device.OpenPropertyStore(STGM_READ) }.ok()?;
    // SAFETY: `store` is a live `IPropertyStore` and `PKEY_DEVICE_FRIENDLY_NAME` is valid.
    let prop = unsafe { store.GetValue(&PKEY_DEVICE_FRIENDLY_NAME) }.ok()?;
    let name = prop.to_string();
    (!name.is_empty()).then_some(name)
}

pub(super) fn get_active_device_by_id(
    enumerator: &IMMDeviceEnumerator,
    id: &str,
) -> Result<IMMDevice, bool> {
    if id.is_empty() || id.contains('\0') {
        return Err(true);
    }
    let wide: Vec<u16> = id.encode_utf16().chain(std::iter::once(0)).collect();
    // SAFETY: `wide` is NUL-terminated UTF-16 alive for the duration of `GetDevice`.
    let device = unsafe { enumerator.GetDevice(PCWSTR(wide.as_ptr())) }.map_err(|_| true)?;
    // SAFETY: `device` is a live `IMMDevice`.
    let state = unsafe { device.GetState() }.map_err(|_| false)?;
    if state == DEVICE_STATE_ACTIVE {
        Ok(device)
    } else {
        Err(true)
    }
}

pub(super) fn resolve_output_device(
    enumerator: &IMMDeviceEnumerator,
    requested: Option<&RequestedAudioDevice>,
) -> Result<(IMMDevice, Option<String>, Option<String>), WasapiOutputError> {
    let device = match requested {
        Some(requested) => get_active_device_by_id(enumerator, &requested.id)
            .map_err(|_| WasapiOutputError::RequestedDeviceNotFound)?,
        None => {
            // SAFETY: the enumerator is live and the arguments are valid enum values.
            unsafe { enumerator.GetDefaultAudioEndpoint(eRender, eConsole) }
                .map_err(|error| WasapiOutputError::NoDefaultDevice(ComCause::of(&error)))?
        }
    };
    let device_id = read_device_id(&device);
    let device_name = read_device_name(&device);
    Ok((device, device_id, device_name))
}

fn query_device_audio_caps(
    device: &IMMDevice,
    flow: EDataFlow,
) -> (Option<BufferSizeRange>, Vec<u32>) {
    let mut mix_rate = None;
    let mut buffer_range = None;

    // SAFETY: `device` is a live `IMMDevice` on a COM-initialized thread.
    if let Ok(client) = unsafe { device.Activate::<IAudioClient>(CLSCTX_ALL, None) } {
        // SAFETY: `client` is a live `IAudioClient`.
        if let Ok(raw) = unsafe { client.GetMixFormat() } {
            // SAFETY: `GetMixFormat` returned a valid `WAVEFORMATEX` block.
            let header = unsafe { std::ptr::read_unaligned(raw) };
            if header.nSamplesPerSec > 0 {
                mix_rate = Some(header.nSamplesPerSec);
            }
            if flow == eRender {
                if let Ok(client3) = client.cast::<IAudioClient3>() {
                    let mut periods = SharedEnginePeriods {
                        default: 0,
                        fundamental: 0,
                        min: 0,
                        max: 0,
                    };
                    // SAFETY: `raw` is a valid `WAVEFORMATEX` alive for this call.
                    let status = unsafe {
                        client3.GetSharedModeEnginePeriod(
                            raw.cast_const(),
                            &mut periods.default,
                            &mut periods.fundamental,
                            &mut periods.min,
                            &mut periods.max,
                        )
                    };
                    if status.is_ok() {
                        buffer_range =
                            policy::supported_buffer_size_range_from_periods(Some(periods));
                    }
                }
            }
            // SAFETY: `raw` was allocated by `GetMixFormat` via CoTaskMemAlloc.
            unsafe { CoTaskMemFree(Some(raw.cast())) };
        }
    }

    (buffer_range, collect_supported_sample_rates(&[], mix_rate))
}

pub(crate) fn enumerate_wasapi_devices(flow: EDataFlow) -> Vec<AudioDeviceDescriptor> {
    let Ok(_com) = ComEnumerationGuard::initialize() else {
        return Vec::new();
    };
    // SAFETY: COM is initialized on this thread.
    let enumerator: IMMDeviceEnumerator =
        match unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) } {
            Ok(enumerator) => enumerator,
            Err(_) => return Vec::new(),
        };
    // SAFETY: `enumerator` is live; `flow` and `eConsole` are valid enum values.
    let default_id = unsafe { enumerator.GetDefaultAudioEndpoint(flow, eConsole) }
        .ok()
        .and_then(|device| read_device_id(&device));
    // SAFETY: `enumerator` is live; `DEVICE_STATE_ACTIVE` filters active endpoints.
    let collection = match unsafe { enumerator.EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE) } {
        Ok(collection) => collection,
        Err(_) => return Vec::new(),
    };
    // SAFETY: `collection` is a live `IMMDeviceCollection`.
    let count = unsafe { collection.GetCount() }.unwrap_or(0);

    let mut descriptors = Vec::new();
    for index in 0..count {
        // SAFETY: `index < count` on a live collection.
        let device = match unsafe { collection.Item(index) } {
            Ok(device) => device,
            Err(_) => continue,
        };
        let Some(id) = read_device_id(&device) else {
            continue;
        };
        let name = read_device_name(&device).unwrap_or_else(|| id.clone());
        let (supported_buffer_size_range, supported_sample_rates) =
            query_device_audio_caps(&device, flow);
        descriptors.push(AudioDeviceDescriptor {
            is_default: default_id.as_deref() == Some(id.as_str()),
            id,
            name,
            supported_buffer_size_range,
            supported_sample_rates,
        });
    }
    sort_device_descriptors(&mut descriptors);
    descriptors
}
