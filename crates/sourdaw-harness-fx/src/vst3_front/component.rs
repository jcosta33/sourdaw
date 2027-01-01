//! Combined VST3 component and edit controller state for the harness echo and instrument classes.

use crate::clap_front::GAIN_PARAM_ID;
use crate::echo::{Echo, ProcessCalls, CHANNELS, GAIN_DEFAULT};
use crate::note_voice::NoteVoice;
use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use vst3::Steinberg::Vst::{
    BusDirection, BusDirections_, BusInfo, BusInfo_::BusFlags_, BusTypes_, IAudioProcessor,
    IComponent, IComponentHandler, IComponentTrait, IEditController, IEditControllerTrait,
    IoMode, MediaType, MediaTypes_, ParamID, ParamValue, ParameterInfo,
    ParameterInfo_::ParameterFlags_, RoutingInfo, String128, TChar,
};
use vst3::Steinberg::{
    int32, kInvalidArgument, kNotImplemented, kResultFalse, kResultOk, tresult, uint32, FIDString,
    FUnknown, IBStream, IPlugView, IPluginBaseTrait, TBool, TUID,
};
use vst3::Class;

use super::{read_chunk, write_chunk, write_tchar};

/// How one class departs from the plain effect.
#[derive(Clone, Copy, Default)]
pub(super) struct Departures {
    pub(super) fails_a_process_call: bool,
    pub(super) refuses_to_start_processing: bool,
    pub(super) refuses_first_processing_start: bool,
    pub(super) refuses_alternate_processing_starts: bool,
    pub(super) refused_processing_starts: u32,
    pub(super) controller_defers_to_processor: bool,
    pub(super) instrument: bool,
}

pub(super) struct Vst3Echo {
    pub(super) echo: Echo,
    /// `Gain` as the controller half believes it. Moved only by the host's
    /// controller calls and by `setComponentState`; the processor's gain moves
    /// only through `ProcessData` and `setState`, as VST3 separates the two.
    controller_gain: AtomicU64,
    pub(super) process_calls: ProcessCalls,
    pub(super) refuses_to_start_processing: bool,
    /// Set while the first `setProcessing(1)` is still to be refused.
    pub(super) refusing_first_start: AtomicBool,
    /// Whether every odd-numbered `setProcessing(1)` is refused, and how many
    /// have been asked so far.
    pub(super) refuses_alternate_starts: bool,
    pub(super) start_requests: AtomicU32,
    /// How many more `setProcessing(1)` calls are to be refused.
    pub(super) start_refusals_left: AtomicU32,
    /// Whether the controller refuses host writes and answers every read from
    /// the processor's own value, with `setProcessing` left at the SDK default.
    pub(super) controller_defers_to_processor: bool,
    /// Whether this is the instrument class, which sounds notes in place of
    /// echoing its input.
    pub(super) instrument: bool,
    pub(super) voice: NoteVoice,
}

impl Class for Vst3Echo {
    type Interfaces = (IComponent, IAudioProcessor, IEditController);
}

impl Vst3Echo {
    pub(super) fn new(departures: Departures) -> Self {
        Self {
            echo: Echo::new(),
            controller_gain: AtomicU64::new(GAIN_DEFAULT.to_bits()),
            process_calls: ProcessCalls::new(departures.fails_a_process_call),
            refuses_to_start_processing: departures.refuses_to_start_processing,
            refusing_first_start: AtomicBool::new(departures.refuses_first_processing_start),
            refuses_alternate_starts: departures.refuses_alternate_processing_starts,
            start_requests: AtomicU32::new(0),
            start_refusals_left: AtomicU32::new(departures.refused_processing_starts),
            controller_defers_to_processor: departures.controller_defers_to_processor,
            instrument: departures.instrument,
            voice: NoteVoice::new(),
        }
    }
}

impl IPluginBaseTrait for Vst3Echo {
    unsafe fn initialize(&self, _context: *mut FUnknown) -> tresult {
        kResultOk
    }

    unsafe fn terminate(&self) -> tresult {
        kResultOk
    }
}

fn is_audio(media: MediaType) -> bool {
    media == MediaTypes_::kAudio as MediaType
}

fn is_event(media: MediaType) -> bool {
    media == MediaTypes_::kEvent as MediaType
}

fn is_input(direction: BusDirection) -> bool {
    direction == BusDirections_::kInput as BusDirection
}

impl Vst3Echo {
    /// An instrument declares no audio input bus; everything else has one bus
    /// each way.
    pub(super) fn has_audio_bus(&self, direction: BusDirection) -> bool {
        !(self.instrument && is_input(direction))
    }
}

pub(super) fn is_direction(direction: BusDirection) -> bool {
    direction == BusDirections_::kInput as BusDirection
        || direction == BusDirections_::kOutput as BusDirection
}

impl IComponentTrait for Vst3Echo {
    unsafe fn getControllerClassId(&self, _class_id: *mut TUID) -> tresult {
        kNotImplemented
    }

    unsafe fn setIoMode(&self, _mode: IoMode) -> tresult {
        kResultOk
    }

    unsafe fn getBusCount(&self, media: MediaType, direction: BusDirection) -> int32 {
        if self.instrument && is_event(media) && is_input(direction) {
            return 1;
        }
        if is_audio(media) && is_direction(direction) && self.has_audio_bus(direction) {
            1
        } else {
            0
        }
    }

    unsafe fn getBusInfo(
        &self,
        media: MediaType,
        direction: BusDirection,
        index: int32,
        bus: *mut BusInfo,
    ) -> tresult {
        if index != 0 || bus.is_null() {
            return kInvalidArgument;
        }
        if self.instrument && is_event(media) && is_input(direction) {
            // SAFETY: `bus` is a valid out parameter.
            let bus = unsafe { &mut *bus };
            bus.mediaType = media;
            bus.direction = direction;
            bus.channelCount = 1;
            write_tchar(&mut bus.name, "Notes");
            bus.busType = BusTypes_::kMain as int32;
            bus.flags = BusFlags_::kDefaultActive as uint32;
            return kResultOk;
        }
        if !is_audio(media) || !is_direction(direction) || !self.has_audio_bus(direction) {
            return kInvalidArgument;
        }
        // SAFETY: `bus` is a valid out parameter.
        let bus = unsafe { &mut *bus };
        bus.mediaType = media;
        bus.direction = direction;
        bus.channelCount = CHANNELS as int32;
        write_tchar(&mut bus.name, "Main");
        bus.busType = BusTypes_::kMain as int32;
        bus.flags = BusFlags_::kDefaultActive as uint32;
        kResultOk
    }

    unsafe fn getRoutingInfo(
        &self,
        _in_info: *mut RoutingInfo,
        _out_info: *mut RoutingInfo,
    ) -> tresult {
        kNotImplemented
    }

    unsafe fn activateBus(
        &self,
        _media: MediaType,
        _direction: BusDirection,
        _index: int32,
        _state: TBool,
    ) -> tresult {
        kResultOk
    }

    unsafe fn setActive(&self, state: TBool) -> tresult {
        if state != 0 {
            self.echo.reset();
            self.voice.reset();
        }
        kResultOk
    }

    unsafe fn setState(&self, state: *mut IBStream) -> tresult {
        // SAFETY: the host passes a live stream for this call.
        let Some(chunk) = (unsafe { read_chunk(state) }) else {
            return kResultFalse;
        };
        if self.echo.load(&chunk) {
            kResultOk
        } else {
            kResultFalse
        }
    }

    unsafe fn getState(&self, state: *mut IBStream) -> tresult {
        // SAFETY: the host passes a live stream for this call.
        unsafe { write_chunk(state, &self.echo.save()) }
    }
}

impl IEditControllerTrait for Vst3Echo {
    unsafe fn setComponentState(&self, state: *mut IBStream) -> tresult {
        // SAFETY: the host passes a live stream for this call.
        let Some(chunk) = (unsafe { read_chunk(state) }) else {
            return kResultFalse;
        };
        let Some(recorded) = crate::state::decode(&chunk) else {
            return kResultFalse;
        };
        self.controller_gain
            .store(recorded.gain.to_bits(), Ordering::Relaxed);
        kResultOk
    }

    /// The controller keeps no state of its own.
    unsafe fn setState(&self, _state: *mut IBStream) -> tresult {
        kResultOk
    }

    unsafe fn getState(&self, _state: *mut IBStream) -> tresult {
        kResultOk
    }

    unsafe fn getParameterCount(&self) -> int32 {
        1
    }

    unsafe fn getParameterInfo(&self, index: int32, info: *mut ParameterInfo) -> tresult {
        if index != 0 || info.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: `info` is a valid out parameter.
        let info = unsafe { &mut *info };
        info.id = GAIN_PARAM_ID;
        write_tchar(&mut info.title, "Gain");
        write_tchar(&mut info.shortTitle, "Gain");
        write_tchar(&mut info.units, "");
        info.stepCount = 0;
        info.defaultNormalizedValue = GAIN_DEFAULT;
        info.unitId = 0;
        info.flags = ParameterFlags_::kCanAutomate as int32;
        kResultOk
    }

    /// No display text: the host's tests read values, never their spelling.
    unsafe fn getParamStringByValue(
        &self,
        _id: ParamID,
        _value_normalized: ParamValue,
        _string: *mut String128,
    ) -> tresult {
        kNotImplemented
    }

    unsafe fn getParamValueByString(
        &self,
        _id: ParamID,
        _string: *mut TChar,
        _value_normalized: *mut ParamValue,
    ) -> tresult {
        kNotImplemented
    }

    /// `Gain`'s range is 0..1, so its plain and normalised values coincide.
    unsafe fn normalizedParamToPlain(&self, _id: ParamID, normalized: ParamValue) -> ParamValue {
        normalized
    }

    unsafe fn plainParamToNormalized(&self, _id: ParamID, plain: ParamValue) -> ParamValue {
        plain
    }

    unsafe fn getParamNormalized(&self, id: ParamID) -> ParamValue {
        if id != GAIN_PARAM_ID {
            return 0.0;
        }
        if self.controller_defers_to_processor {
            return self.echo.gain();
        }
        f64::from_bits(self.controller_gain.load(Ordering::Relaxed))
    }

    unsafe fn setParamNormalized(&self, id: ParamID, value: ParamValue) -> tresult {
        if id != GAIN_PARAM_ID {
            return kInvalidArgument;
        }
        if self.controller_defers_to_processor {
            return kResultFalse;
        }
        self.controller_gain
            .store(value.to_bits(), Ordering::Relaxed);
        kResultOk
    }

    unsafe fn setComponentHandler(&self, _handler: *mut IComponentHandler) -> tresult {
        kResultOk
    }

    unsafe fn createView(&self, _name: FIDString) -> *mut IPlugView {
        ptr::null_mut()
    }
}
