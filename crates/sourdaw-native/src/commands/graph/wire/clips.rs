use daw_engine::timeline::ClipPassScope;
use serde::Deserialize;
use serde_json::Value;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipPlaybackPayload {
    pub track_id: String,
    pub source: ClipSourcePayload,
    pub start_time: f64,
    pub source_offset_seconds: f64,
    pub duration_seconds: f64,
    pub playback_rate: f64,
    pub gain: f64,
    pub fade: ClipFadePayload,
    /// The loop passes this playback sounds on. Absent means every pass,
    /// which is what an offline render and every playback that does not meet
    /// a loop seam ask for.
    #[serde(default, deserialize_with = "deserialize_pass_scope")]
    pub pass_scope: ClipPassScopePayload,
    /// The stretch of this playback that sounds, and where: a part a loop
    /// seam or an export's region end cuts from it. Absent means the whole
    /// playback.
    #[serde(default)]
    pub window: Option<ClipWindowPayload>,
    /// The contract's gain envelope. The native wire has no envelope
    /// vocabulary; it is read only so a windowed playback carrying one is
    /// refused rather than played flat.
    #[serde(default)]
    pub envelope: Option<serde::de::IgnoredAny>,
}

/// Mirror of the contract's `AudioGraphClipWindow`: frames counted at
/// `sample_rate`, checked whole before they place anything.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipWindowPayload {
    pub from_frame: f64,
    pub to_frame: f64,
    pub at_frame: f64,
    pub sample_rate: f64,
    /// Frames at the window's end that also ramp to zero; absent means none.
    #[serde(default)]
    pub closing_fade_frames: Option<f64>,
}

/// Mirror of the contract's `AudioGraphClipPassScope`; any other value fails
/// the batch's decode rather than playing on a pass nobody asked for.
#[derive(Debug, Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum ClipPassScopePayload {
    #[default]
    EveryPass,
    EntryPass,
    AfterWrap,
}

pub(in crate::commands::graph) fn deserialize_pass_scope<'de, D>(
    deserializer: D,
) -> Result<ClipPassScopePayload, D::Error>
where
    D: serde::Deserializer<'de>,
{
    ClipPassScopePayload::deserialize(deserializer)
        .map_err(|err| serde::de::Error::custom(format!("passScope: {err}")))
}

impl From<ClipPassScopePayload> for ClipPassScope {
    fn from(scope: ClipPassScopePayload) -> Self {
        match scope {
            ClipPassScopePayload::EveryPass => Self::EveryPass,
            ClipPassScopePayload::EntryPass => Self::EntryPass,
            ClipPassScopePayload::AfterWrap => Self::AfterWrap,
        }
    }
}

/// The contract's `buffer` field is the *web* realisation of the source and
/// cannot cross this wire; only the identity does.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipSourcePayload {
    pub source_id: String,
    #[serde(default)]
    pub material_version: Option<String>,
}

#[derive(Debug)]
pub struct ClipFadePayload {
    pub(in crate::commands::graph) legacy: LegacyClipFadePayload,
    pub(in crate::commands::graph) intervals: Option<FractionalFadeIntervals>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::commands::graph) struct LegacyClipFadePayload {
    #[serde(default)]
    pub fade_in: Option<FadeInPayload>,
    #[serde(default)]
    pub fade_out: Option<FadeOutPayload>,
    pub micro_fade_seconds: f64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::commands::graph) struct FractionalFadeIntervals {
    pub(in crate::commands::graph) legacy: LegacyClipFadePayload,
    #[serde(default)]
    pub(in crate::commands::graph) fade_in: Option<FractionalFadeInterval>,
    #[serde(default)]
    pub(in crate::commands::graph) fade_out: Option<FractionalFadeInterval>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::commands::graph) struct FractionalFadeInterval {
    pub(in crate::commands::graph) start_time: f64,
    pub(in crate::commands::graph) end_time: f64,
    pub(in crate::commands::graph) start_gain: f64,
    pub(in crate::commands::graph) end_gain: f64,
}

impl<'de> Deserialize<'de> for ClipFadePayload {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = Value::deserialize(deserializer)?;
        let object = value
            .as_object()
            .ok_or_else(|| serde::de::Error::custom("fade must be an object"))?;
        if let Some(intervals) = object.get("fractionalIntervals") {
            if object.keys().any(|key| key != "fractionalIntervals") {
                return Err(serde::de::Error::custom(
                    "fractionalIntervals cannot be mixed with other fade fields",
                ));
            }
            if let Some(legacy_value) = intervals.get("legacy") {
                let legacy = legacy_value.as_object().ok_or_else(|| {
                    serde::de::Error::custom("fractionalIntervals legacy must be an object")
                })?;
                if legacy
                    .keys()
                    .any(|key| !["fadeIn", "fadeOut", "microFadeSeconds"].contains(&key.as_str()))
                {
                    return Err(serde::de::Error::custom(
                        "unknown fractionalIntervals legacy field",
                    ));
                }
                for (name, allowed) in [("fadeIn", "reachesFullAt"), ("fadeOut", "beginsAt")] {
                    if let Some(side_value) = legacy.get(name).filter(|value| !value.is_null()) {
                        let side = side_value.as_object().ok_or_else(|| {
                            serde::de::Error::custom(format!(
                                "fractionalIntervals legacy {name} must be an object"
                            ))
                        })?;
                        if side.keys().any(|key| key != allowed) {
                            return Err(serde::de::Error::custom(format!(
                                "unknown fractionalIntervals legacy {name} field"
                            )));
                        }
                    }
                }
            }
            let intervals: FractionalFadeIntervals =
                serde_json::from_value(intervals.clone()).map_err(serde::de::Error::custom)?;
            if intervals.fade_in.is_none() && intervals.fade_out.is_none() {
                return Err(serde::de::Error::custom(
                    "fractionalIntervals requires a fade side",
                ));
            }
            for side in [&intervals.fade_in, &intervals.fade_out]
                .into_iter()
                .flatten()
            {
                if !side.start_time.is_finite()
                    || !side.end_time.is_finite()
                    || side.start_time >= side.end_time
                    || !side.start_gain.is_finite()
                    || !side.end_gain.is_finite()
                    || !(0.0..=1.0).contains(&side.start_gain)
                    || !(0.0..=1.0).contains(&side.end_gain)
                {
                    return Err(serde::de::Error::custom("invalid fractional fade interval"));
                }
            }
            let legacy = intervals.legacy.clone();
            Ok(Self {
                legacy,
                intervals: Some(intervals),
            })
        } else {
            let legacy = serde_json::from_value(value).map_err(serde::de::Error::custom)?;
            Ok(Self {
                legacy,
                intervals: None,
            })
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FadeInPayload {
    #[serde(default)]
    pub reaches_full_at: Option<f64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FadeOutPayload {
    #[serde(default)]
    pub begins_at: Option<f64>,
}

// ── Result payload (mirror of AudioGraphApplyResult) ───────────────────────
