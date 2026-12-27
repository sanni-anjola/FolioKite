use serde::Deserialize;
use std::collections::BTreeMap;

/// Relative clockwise quarter turns. Exceptions replace the default on specific pages.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Rotation {
    pub all: u8,
    pub overrides: BTreeMap<u32, u8>,
}

impl Rotation {
    /// qpdf wants disjoint, one-based page ranges. Never expand an all-page
    /// rotation into one argument per page.
    pub fn arguments(&self, pages: u32) -> Result<Vec<String>, &'static str> {
        if self.all > 3 || pages == 0 {
            return Err("Invalid rotation.");
        }
        let mut groups: [Vec<String>; 4] = Default::default();
        let mut start = 1u64;
        let mut append = |turns: u8, from: u64, to: u64| {
            if turns == 0 || from > to {
                return;
            }
            groups[turns as usize].push(if from == to {
                from.to_string()
            } else {
                format!("{from}-{to}")
            });
        };
        for (&page, &turns) in &self.overrides {
            if page == 0 || page > pages || turns > 3 {
                return Err("Invalid page or angle.");
            }
            let n = u64::from(page);
            append(self.all, start, n - 1);
            append(turns, n, n);
            start = n + 1;
        }
        append(self.all, start, pages.into());
        Ok(groups
            .iter()
            .enumerate()
            .filter(|(_, r)| !r.is_empty())
            .map(|(i, r)| format!("--rotate=+{}:{}", i * 90, r.join(",")))
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exceptions_are_absolute_relative_to_original() {
        let r = Rotation {
            all: 1,
            overrides: [(1, 0), (3, 3), (8, 3)].into(),
        };
        assert_eq!(
            r.arguments(8).unwrap(),
            ["--rotate=+90:2,4-7", "--rotate=+270:3,8"]
        );
        assert!(r.arguments(7).is_err());
    }
    #[test]
    fn does_not_expand_large_ranges() {
        let r = Rotation {
            all: 2,
            ..Rotation::default()
        };
        assert_eq!(
            r.arguments(u32::MAX).unwrap(),
            ["--rotate=+180:1-4294967295"]
        );
        assert!(Rotation::default().arguments(100).unwrap().is_empty());
    }
}
