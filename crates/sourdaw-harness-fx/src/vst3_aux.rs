//! VST3 multi-output instrument fixtures for auxiliary return testing.

use crate::clap_front::GAIN_PARAM_ID;
use crate::echo::{Echo, GainPoints, GAIN_DEFAULT};
use crate::note_voice::NoteVoice;
use crate::vst3_front::{read_chunk, write_chunk, write_tchar};
use std::cell::Cell;
use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use vst3::Steinberg::Vst::{
    BusDirection, BusDirections_, BusInfo, BusInfo_::BusFlags_, BusTypes_, Event,
    Event_::EventTypes_, IAudioProcessor, IAudioProcessorTrait, IComponent, IComponentHandler,
    IComponentTrait, IEditController, IEditControllerTrait, IEventListTrait,
    IParamValueQueueTrait, IParameterChangesTrait, IoMode, MediaType, MediaTypes_, ParamID,
    ParamValue, ParameterInfo, ParameterInfo_::ParameterFlags_, ProcessData, ProcessSetup,
    RoutingInfo, SpeakerArr, SpeakerArrangement, String128, SymbolicSampleSizes_, TChar,
};
use vst3::Steinberg::{
    int32, kInvalidArgument, kNotImplemented, kResultFalse, kResultOk, tresult, uint32, FIDString,
    FUnknown, IBStream, IPlugView, IPluginBaseTrait, TBool, TUID,
};
use vst3::{uid, Class, ComPtr, ComRef, ComWrapper};

mod process;

pub const VST3_AUX_INSTRUMENT_CLASS_ID: TUID =
    uid(0x5D0A_F0E5, 0x4A7C_4F1B, 0x9C3E_2B61, 0x7E0D_F4B6);
pub const VST3_AUX_REORDERED_CLASS_ID: TUID =
    uid(0x5D0A_F0E5, 0x4A7C_4F1B, 0x9C3E_2B61, 0x7E0D_F4B7);

pub(crate) const AUX_INSTRUMENT_CLASS_NAME: &str = "Sourdaw Harness Fx Aux Instrument";
pub(crate) const AUX_REORDERED_CLASS_NAME: &str = "Sourdaw Harness Fx Aux Reordered";

type OutputBusSpec = (&'static str, SpeakerArrangement, &'static [f32]);

const MAIN_OUTPUT: OutputBusSpec = ("Main", SpeakerArr::kStereo, &[0.5, -0.25]);
const MONO_RETURN: OutputBusSpec = ("Mono Return", SpeakerArr::kMono, &[0.375]);
const RETURN_B: OutputBusSpec = ("Return B", SpeakerArr::kStereo, &[-0.375, 0.125]);

const MONO_FIRST_OUTPUTS: [OutputBusSpec; 3] = [MAIN_OUTPUT, MONO_RETURN, RETURN_B];
const REORDERED_OUTPUTS: [OutputBusSpec; 3] = [MAIN_OUTPUT, RETURN_B, MONO_RETURN];

pub(crate) fn is_aux_instrument_class(class_id: &TUID) -> bool {
    *class_id == VST3_AUX_INSTRUMENT_CLASS_ID || *class_id == VST3_AUX_REORDERED_CLASS_ID
}

pub(crate) fn create(class_id: &TUID) -> Option<ComPtr<FUnknown>> {
    let reordered = if *class_id == VST3_AUX_INSTRUMENT_CLASS_ID {
        false
    } else if *class_id == VST3_AUX_REORDERED_CLASS_ID {
        true
    } else {
        return None;
    };
    ComWrapper::new(Vst3AuxInstrument::new(reordered)).to_com_ptr::<FUnknown>()
}

struct Vst3AuxInstrument {
    pub(super) outputs: &'static [OutputBusSpec; 3],
    pub(super) echo: Echo,
    pub(super) controller_gain: AtomicU64,
    pub(super) voice: NoteVoice,
    pub(super) aux_phase: Cell<u8>,
    pub(super) component_active: AtomicBool,
    pub(super) active_output_buses: AtomicUsize,
}

impl Class for Vst3AuxInstrument {
    type Interfaces = (IComponent, IAudioProcessor, IEditController);
}

impl Vst3AuxInstrument {
    fn new(reordered: bool) -> Self {
        Self {
            outputs: if reordered {
                &REORDERED_OUTPUTS
            } else {
                &MONO_FIRST_OUTPUTS
            },
            echo: Echo::new(),
            controller_gain: AtomicU64::new(GAIN_DEFAULT.to_bits()),
            voice: NoteVoice::new(),
            aux_phase: Cell::new(0),
            component_active: AtomicBool::new(false),
            active_output_buses: AtomicUsize::new(1),
        }
    }
}

impl IPluginBaseTrait for Vst3AuxInstrument {
    unsafe fn initialize(&self, _context: *mut FUnknown) -> tresult {
        kResultOk
    }

    unsafe fn terminate(&self) -> tresult {
        kResultOk
    }
}

impl IComponentTrait for Vst3AuxInstrument {
    unsafe fn getControllerClassId(&self, _class_id: *mut TUID) -> tresult {
        kNotImplemented
    }

    unsafe fn setIoMode(&self, _mode: IoMode) -> tresult {
        kResultOk
    }

    unsafe fn getBusCount(&self, media: MediaType, direction: BusDirection) -> int32 {
        if media == MediaTypes_::kEvent as MediaType
            && direction == BusDirections_::kInput as BusDirection
        {
            return 1;
        }
        if media == MediaTypes_::kAudio as MediaType
            && direction == BusDirections_::kOutput as BusDirection
        {
            return self.outputs.len() as int32;
        }
        0
    }

    unsafe fn getBusInfo(
        &self,
        media: MediaType,
        direction: BusDirection,
        index: int32,
        bus: *mut BusInfo,
    ) -> tresult {
        if bus.is_null() {
            return kInvalidArgument;
        }
        if media == MediaTypes_::kEvent as MediaType
            && direction == BusDirections_::kInput as BusDirection
            && index == 0
        {
            // SAFETY: `bus` is non-null and writable for the call.
            let bus = unsafe { &mut *bus };
            bus.mediaType = media;
            bus.direction = direction;
            bus.channelCount = 1;
            write_tchar(&mut bus.name, "Notes");
            bus.busType = BusTypes_::kMain as int32;
            bus.flags = BusFlags_::kDefaultActive as uint32;
            return kResultOk;
        }
        if media != MediaTypes_::kAudio as MediaType
            || direction != BusDirections_::kOutput as BusDirection
        {
            return kInvalidArgument;
        }
        let Ok(row) = usize::try_from(index) else {
            return kInvalidArgument;
        };
        let Some((name, arrangement, _)) = self.outputs.get(row) else {
            return kInvalidArgument;
        };
        // SAFETY: `bus` is non-null and writable for the call.
        let bus = unsafe { &mut *bus };
        bus.mediaType = media;
        bus.direction = direction;
        bus.channelCount = arrangement.count_ones() as int32;
        write_tchar(&mut bus.name, name);
        if row == 0 {
            bus.busType = BusTypes_::kMain as int32;
            bus.flags = BusFlags_::kDefaultActive as uint32;
        } else {
            bus.busType = BusTypes_::kAux as int32;
            bus.flags = 0;
        }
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
        media: MediaType,
        direction: BusDirection,
        index: int32,
        state: TBool,
    ) -> tresult {
        if self.component_active.load(Ordering::Relaxed) {
            return kResultFalse;
        }
        if media == MediaTypes_::kEvent as MediaType {
            return if direction == BusDirections_::kInput as BusDirection && index == 0 {
                kResultOk
            } else {
                kInvalidArgument
            };
        }
        if media != MediaTypes_::kAudio as MediaType
            || direction != BusDirections_::kOutput as BusDirection
        {
            return kInvalidArgument;
        }
        let Ok(row) = usize::try_from(index) else {
            return kInvalidArgument;
        };
        if row >= self.outputs.len() {
            return kInvalidArgument;
        }
        if state != 0 {
            self.active_output_buses
                .fetch_or(1usize << row, Ordering::Relaxed);
        } else {
            self.active_output_buses
                .fetch_and(!(1usize << row), Ordering::Relaxed);
        }
        kResultOk
    }

    unsafe fn setActive(&self, state: TBool) -> tresult {
        self.component_active.store(state != 0, Ordering::Relaxed);
        if state != 0 {
            self.echo.reset();
            self.voice.reset();
            self.aux_phase.set(0);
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

impl IEditControllerTrait for Vst3AuxInstrument {
    unsafe fn setComponentState(&self, state: *mut IBStream) -> tresult {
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
        // SAFETY: `info` is non-null and writable.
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

    unsafe fn normalizedParamToPlain(&self, _id: ParamID, normalized: ParamValue) -> ParamValue {
        normalized
    }

    unsafe fn plainParamToNormalized(&self, _id: ParamID, plain: ParamValue) -> ParamValue {
        plain
    }

    unsafe fn getParamNormalized(&self, id: ParamID) -> ParamValue {
        if id == GAIN_PARAM_ID {
            f64::from_bits(self.controller_gain.load(Ordering::Relaxed))
        } else {
            0.0
        }
    }

    unsafe fn setParamNormalized(&self, id: ParamID, value: ParamValue) -> tresult {
        if id != GAIN_PARAM_ID {
            return kInvalidArgument;
        }
        self.controller_gain
            .store(value.clamp(0.0, 1.0).to_bits(), Ordering::Relaxed);
        kResultOk
    }

    unsafe fn setComponentHandler(&self, _handler: *mut IComponentHandler) -> tresult {
        kResultOk
    }

    unsafe fn createView(&self, _name: FIDString) -> *mut IPlugView {
        ptr::null_mut()
    }
}
