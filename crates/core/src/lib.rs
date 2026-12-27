//! Compression choices ordered by processing intensity, not guaranteed fidelity.
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Profile {
    Lossless,
    Detail,
    Balanced,
    Compact,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Candidate {
    pub profile: Profile,
    pub bytes: u64,
    pub validated: bool,
}

#[derive(Debug, Serialize)]
pub struct Choices {
    pub options: Vec<Candidate>,
    /// None means keep the original.
    pub recommended: Option<Profile>,
    /// None means no maximum was requested.
    pub within_limit: Option<bool>,
}

/// Accept measured results only. Don't offer a lower-quality profile that saves
/// no additional bytes. A smaller version always starts from the original.
pub fn suggest(original: u64, trials: &[Candidate], limit: Option<u64>) -> Choices {
    let mut ranked = trials.to_vec();
    ranked.sort_by_key(|c| (c.profile, c.bytes));
    let mut smallest = original;
    ranked.retain(|c| {
        if c.validated && c.bytes > 0 && c.bytes < smallest {
            smallest = c.bytes;
            true
        } else {
            false
        }
    });
    let pick = match limit {
        Some(max) if original <= max => None,
        Some(max) => ranked.iter().find(|c| c.bytes <= max).or(ranked.last()),
        None => {
            // Prefer detail when it is within 10% of the balanced file size.
            // Compact is an explicit choice, never the default in automatic mode.
            let normal = ranked.iter().filter(|c| c.profile != Profile::Compact);
            normal.clone().next_back().and_then(|best| {
                normal
                    .clone()
                    .find(|c| u128::from(c.bytes) * 10 <= u128::from(best.bytes) * 11)
            })
        }
    };
    Choices {
        recommended: pick.map(|c| c.profile),
        within_limit: limit.map(|max| smallest <= max),
        options: ranked,
    }
}

/// Approximate bytes for uniform scans only. Do not feed forecasts into suggest().
pub fn estimate_scan(original: u64, sample: u64, compressed_sample: u64) -> Option<u64> {
    if original == 0 || sample == 0 || compressed_sample == 0 {
        return None;
    }
    let bytes = (u128::from(original) * u128::from(compressed_sample)).div_ceil(sample.into());
    u64::try_from(bytes).ok()
}

#[cfg(test)]
mod tests {
    use super::{Profile::*, *};

    fn good(profile: Profile, bytes: u64) -> Candidate {
        Candidate {
            profile,
            bytes,
            validated: true,
        }
    }

    #[test]
    fn recommends_without_a_limit_and_keeps_smaller_option() {
        let options = [good(Compact, 50), good(Balanced, 100), good(Detail, 250)];
        let choice = suggest(900, &options, None);
        assert_eq!(choice.recommended, Some(Balanced));
        assert_eq!(choice.options.last(), Some(&good(Compact, 50)));
        assert_eq!(choice.within_limit, None);
    }

    #[test]
    fn prefers_detail_when_close_and_ignores_dominated_results() {
        let choice = suggest(
            500,
            &[good(Detail, 110), good(Balanced, 100), good(Compact, 105)],
            None,
        );
        assert_eq!(choice.recommended, Some(Detail));
        assert_eq!(choice.options.len(), 2);
    }

    #[test]
    fn compact_requires_opt_in() {
        assert_eq!(suggest(300, &[good(Compact, 100)], None).recommended, None);
    }

    #[test]
    fn discards_invalid_or_larger_outputs() {
        let trials = [
            good(Detail, 0),
            good(Lossless, 200),
            Candidate {
                validated: false,
                ..good(Balanced, 20)
            },
            good(Compact, 101),
        ];
        let result = suggest(100, &trials, Some(25));
        assert!(result.options.is_empty());
        assert_eq!(result.recommended, None);
        assert_eq!(result.within_limit, Some(false));
    }

    #[test]
    fn optional_limit_chooses_least_aggressive_fit_and_reports_misses() {
        let trials = [good(Lossless, 200), good(Balanced, 100), good(Compact, 75)];
        assert_eq!(suggest(300, &trials, Some(300)).recommended, None);
        assert_eq!(suggest(300, &trials, Some(100)).recommended, Some(Balanced));
        let miss = suggest(300, &trials, Some(70));
        assert_eq!(miss.recommended, Some(Compact));
        assert_eq!(miss.within_limit, Some(false));
    }

    #[test]
    fn supports_files_above_four_gib_and_rejects_bad_samples() {
        let huge = 12_u64 << 30;
        assert_eq!(
            estimate_scan(huge, 10_000_000_000, 5_000_000_000),
            Some(huge / 2)
        );
        assert_eq!(estimate_scan(huge, 0, 10), None);
        assert_eq!(estimate_scan(u64::MAX, 1, 2), None);
        assert_eq!(
            suggest(huge, &[good(Lossless, huge / 2)], None).recommended,
            Some(Lossless)
        );
    }
}

pub mod rotation;
