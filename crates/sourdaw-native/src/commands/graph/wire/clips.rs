use daw_engine::timeline::ClipPassScope;
use serde::Deserialize;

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

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipFadePayload {
    #[serde(default)]
    pub fade_in: Option<FadeInPayload>,
    #[serde(default)]
    pub fade_out: Option<FadeOutPayload>,
    pub micro_fade_seconds: f64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FadeInPayload {
    #[serde(default)]
    pub reaches_full_at: Option<f64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FadeOutPayload {
    #[serde(default)]
    pub begins_at: Option<f64>,
}

// ── Result payload (mirror of AudioGraphApplyResult) ───────────────────────
