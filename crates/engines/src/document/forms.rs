//! Read only field dictionaries. Page content and image streams stay in qpdf.
use super::*;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

use super::appearance::Writer;

pub(super) const ACTIVE: &str = "This form uses actions or calculations that FolioKite can’t run";
const UNSUPPORTED: &str = "This form uses unsupported fields or appearances";
pub(super) const PARTIAL: &str = "Interactive form · some fields can’t be filled here";
const LIMIT: &str = "This form exceeds the field limit for safe editing";
const VERIFY: &str = "Couldn’t verify the saved fields. Your changes are still here.";
type Check<T> = std::result::Result<T, &'static str>;
pub type Changes = BTreeMap<String, Vec<String>>;

#[derive(Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Text,
    Multiline,
    Checkbox,
    Radio,
    Dropdown,
    List,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Widget {
    name: String,
    label: String,
    kind: Kind,
    page: u32,
    rect: [f64; 4],
    required: bool,
    read_only: bool,
    value: Vec<String>,
    options: Vec<(String, String)>,
    multiple: bool,
    export: String,
    max_length: Option<usize>,
    size: f64,
    align: u64,
    #[serde(skip)]
    comb: bool,
    #[serde(skip)]
    annotation: String,
    #[serde(skip)]
    field: String,
}

pub struct Form {
    widgets: Vec<Widget>,
    objects: BTreeMap<String, Value>,
    last: u64,
    /// Some fields were left out and stay exactly as they are in the file.
    pub(super) partial: bool,
}
impl Form {
    pub fn widgets(&self) -> &[Widget] {
        &self.widgets
    }
}

// qpdf may classify even short PDF text strings as binary. Only decode these
// at known text keys, never in arbitrary objects or appearance streams.
pub(super) fn string(v: &Value) -> Check<String> {
    let raw = v.as_str().ok_or(UNSUPPORTED)?;
    if let Some(s) = raw.strip_prefix("u:") {
        return Ok(s.to_owned());
    }
    let hex = raw
        .strip_prefix("b:")
        .filter(|h| h.is_ascii() && h.len() % 2 == 0)
        .ok_or(UNSUPPORTED)?;
    let bytes = (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).map_err(|_| UNSUPPORTED))
        .collect::<Check<Vec<_>>>()?;
    if let Some(text) = bytes.strip_prefix(&[0xfe, 0xff]) {
        let (units, remainder) = text.as_chunks::<2>();
        if !remainder.is_empty() {
            return Err(UNSUPPORTED);
        }
        return char::decode_utf16(units.iter().copied().map(u16::from_be_bytes))
            .collect::<std::result::Result<String, _>>()
            .map_err(|_| UNSUPPORTED);
    }
    if let Some(text) = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]) {
        return String::from_utf8(text.to_owned()).map_err(|_| UNSUPPORTED);
    }
    // PDFDocEncoding differs from Latin-1 at the diacritics and punctuation.
    bytes
        .into_iter()
        .map(|b| match b {
            0x18..=0x1f => "˘ˇˆ˙˝˛˚˜"
                .chars()
                .nth((b - 0x18) as usize)
                .ok_or(UNSUPPORTED),
            0x80..=0x9e => "•†‡…—–ƒ⁄‹›−‰„“”‘’‚™ﬁﬂŁŒŠŸŽıłœšž"
                .chars()
                .nth((b - 0x80) as usize)
                .ok_or(UNSUPPORTED),
            0xa0 => Ok('€'),
            0x7f | 0x9f | 0xad => Err(UNSUPPORTED),
            _ => Ok(char::from(b)),
        })
        .collect()
}

#[test]
fn binary_field_strings() {
    assert_eq!(string(&json!("b:5a6feb")).unwrap(), "Zoë");
    assert_eq!(string(&json!("b:feff005a006f00eb")).unwrap(), "Zoë");
    assert_eq!(string(&json!("b:92a0")).unwrap(), "™€");
    assert!(string(&json!("b:feffd800")).is_err());
    assert!(string(&json!("b:ff0")).is_err());
}
fn refs(array: &Value) -> Check<Vec<String>> {
    array
        .as_array()
        .ok_or(UNSUPPORTED)?
        .iter()
        .map(|r| Ok(r.as_str().ok_or(UNSUPPORTED)?.to_owned()))
        .collect()
}

struct Skip {
    reason: &'static str,
    button: bool,
}

impl Form {
    pub(super) fn inspect(
        source: &SourceFile,
        report: &Value,
        catalog: &Value,
        cancel: &AtomicBool,
    ) -> Check<Self> {
        if catalog["/CO"].as_array().is_some_and(|a| !a.is_empty()) || catalog["/CO"].is_string() {
            return Err(ACTIVE);
        }
        if catalog["/SigFlags"].as_u64().unwrap_or(0) & 2 != 0 {
            return Err("This form requires incremental saving");
        }
        let fields = report["fields"].as_array().ok_or(UNSUPPORTED)?;
        if fields.is_empty() || fields.len() > 8000 {
            return Err(if fields.is_empty() {
                UNSUPPORTED
            } else {
                LIMIT
            });
        }
        let mut pending = refs(&catalog["/Fields"])?;
        let mut objects = BTreeMap::new();
        let mut last = 0;
        let mut budget = 16usize << 20;
        // Walk the actual tree too. A signature or action need not have a visible widget.
        for _ in 0..24 {
            if pending.is_empty() {
                break;
            }
            if pending.len() + objects.len() > 16000 {
                return Err(LIMIT);
            }
            let mut next = Vec::new();
            for batch in pending.chunks(512) {
                let mut cmd = Command::new(source.engine);
                cmd.args(["--json", "--json-key=qpdf"]);
                for r in batch {
                    let (id, gen_num) = r
                        .strip_suffix(" R")
                        .and_then(|s| s.split_once(' '))
                        .ok_or(UNSUPPORTED)?;
                    let id = id.parse::<u32>().map_err(|_| UNSUPPORTED)?;
                    let generation = gen_num.parse::<u16>().map_err(|_| UNSUPPORTED)?;
                    cmd.arg(format!("--json-object={id},{generation}"));
                }
                let data = source
                    .read(&mut cmd, 16 << 20, cancel, 90, UNSUPPORTED)
                    .map_err(|_| UNSUPPORTED)?;
                budget = budget.checked_sub(data.len()).ok_or(LIMIT)?;
                let mut raw: Value = serde_json::from_slice(&data).map_err(|_| UNSUPPORTED)?;
                last = raw["qpdf"][0]["maxobjectid"]
                    .as_u64()
                    .filter(|&n| n < 2_000_000_000)
                    .ok_or(UNSUPPORTED)?;
                for r in batch {
                    let obj = raw["qpdf"][1][format!("obj:{r}")]["value"].take();
                    if !obj.is_object() || objects.contains_key(r) {
                        return Err(UNSUPPORTED);
                    }
                    if obj["/FT"] == "/Sig" && !obj["/V"].is_null() {
                        return Err("Signature present · not verified");
                    }
                    if !obj["/Kids"].is_null() {
                        next.extend(refs(&obj["/Kids"])?);
                    }
                    objects.insert(r.clone(), obj);
                }
            }
            pending = next;
        }
        if !pending.is_empty() {
            return Err(LIMIT);
        }
        let mut form = Form {
            widgets: Vec::new(),
            objects,
            last,
            partial: false,
        };
        // Leave out a whole field, never just one of its widgets. Otherwise a
        // new value could disagree with an appearance that was not redrawn.
        let mut skipped = BTreeMap::<&str, Skip>::new();
        let mut seen = BTreeMap::<String, usize>::new();
        let mut annotations = BTreeSet::new();
        let mut widget_budget = 8usize << 20;
        for f in fields {
            if f["fieldtype"] == "/Sig" {
                continue;
            }
            let name = f["fullname"].as_str().unwrap_or_default();
            let w = match form.widget(f, catalog) {
                Ok(w) => w,
                Err(reason) => {
                    // A push button holds no value, so nobody needs to fill it.
                    let button = f["fieldtype"] == "/Btn"
                        && f["fieldflags"].as_u64().unwrap_or(0) & 65536 != 0;
                    let skip = skipped.entry(name).or_insert(Skip {
                        reason,
                        button: true,
                    });
                    skip.button &= button;
                    continue;
                }
            };
            widget_budget = widget_budget
                .checked_sub(serde_json::to_vec(&w).map_err(|_| LIMIT)?.len())
                .ok_or(LIMIT)?;
            if !annotations.insert(w.annotation.clone()) {
                return Err(UNSUPPORTED);
            }
            if let Some(i) = seen.get(&w.name) {
                let prev = &form.widgets[*i];
                if prev.kind != w.kind
                    || prev.read_only != w.read_only
                    || prev.value != w.value
                    || prev.options != w.options
                    || (w.kind == Kind::Checkbox && prev.export != w.export)
                {
                    skipped.insert(
                        name,
                        Skip {
                            reason: UNSUPPORTED,
                            button: false,
                        },
                    );
                    continue;
                }
            } else {
                seen.insert(w.name.clone(), form.widgets.len());
            }
            form.widgets.push(w);
        }
        form.widgets
            .retain(|w| !skipped.contains_key(w.name.as_str()));
        form.partial = skipped.values().any(|s| !s.button);
        if !form.widgets.iter().any(|w| !w.read_only) {
            return Err(skipped
                .values()
                .find(|s| !s.button)
                .map_or("This form has no editable fields", |s| s.reason));
        }
        form.widgets.sort_by_key(|w| w.page);
        Ok(form)
    }

    fn widget(&self, f: &Value, catalog: &Value) -> Check<Widget> {
        let annotation = f["annotation"]["object"]
            .as_str()
            .ok_or(UNSUPPORTED)?
            .to_owned();
        let obj = self.objects.get(&annotation).ok_or(UNSUPPORTED)?;
        let mut chain = vec![obj];
        let mut field = annotation.clone();
        let mut named = !obj["/T"].is_null();
        while let Some(parent) = chain.last().unwrap()["/Parent"].as_str() {
            if chain.len() >= 24 {
                return Err(UNSUPPORTED);
            }
            let p = self.objects.get(parent).ok_or(UNSUPPORTED)?;
            if !named && !p["/T"].is_null() {
                field = parent.to_owned();
                named = true;
            }
            chain.push(p);
        }
        if chain
            .iter()
            .any(|o| !o["/AA"].is_null() || !o["/A"].is_null())
        {
            return Err(ACTIVE);
        }
        let inherited = |key: &str| {
            chain
                .iter()
                .find_map(|o| o.get(key))
                .unwrap_or(&catalog[key])
        };
        let name = f["fullname"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 1024)
            .ok_or(UNSUPPORTED)?
            .to_owned();
        let flags = f["fieldflags"].as_u64().ok_or(UNSUPPORTED)?;
        let ann = obj["/F"].as_u64().unwrap_or(0);
        if !named
            || obj["/Subtype"] != "/Widget"
            || ann & (1 | 2 | 32) != 0
            || obj["/MK"]["/R"].as_i64().unwrap_or(0) != 0
        {
            return Err(UNSUPPORTED);
        }
        let kind = match f["fieldtype"].as_str() {
            Some("/Tx") if flags & (8192 | 1048576 | 33554432) == 0 => {
                if flags & 4096 != 0 {
                    Kind::Multiline
                } else {
                    Kind::Text
                }
            }
            Some("/Btn") if f["ischeckbox"] == true => Kind::Checkbox,
            Some("/Btn") if f["isradiobutton"] == true => Kind::Radio,
            Some("/Ch") if flags & 262144 == 0 => {
                if flags & 131072 != 0 {
                    Kind::Dropdown
                } else {
                    Kind::List
                }
            }
            _ => return Err(UNSUPPORTED),
        };
        let mut options = vec![];
        if matches!(kind, Kind::Dropdown | Kind::List) {
            for pair in inherited("/Opt").as_array().ok_or(UNSUPPORTED)? {
                let (v, l) = if pair.is_array() {
                    (string(&pair[0])?, string(&pair[1])?)
                } else {
                    (string(pair)?, string(pair)?)
                };
                options.push((v, l));
            }
        }
        let mut export = String::new();
        let v = inherited("/V");
        let value = if matches!(kind, Kind::Radio | Kind::Checkbox) {
            let states = obj["/AP"]["/N"].as_object().ok_or(UNSUPPORTED)?;
            // Many forms leave out the empty "/Off" drawing.
            let mut on = states.keys().filter(|k| *k != "/Off");
            export = on
                .next()
                .filter(|k| k.starts_with('/') && k.len() > 1)
                .ok_or(UNSUPPORTED)?
                .clone();
            if on.next().is_some() {
                return Err(UNSUPPORTED);
            }
            if v.is_null() || v == "/Off" {
                vec![]
            } else {
                vec![v.as_str().ok_or(UNSUPPORTED)?.to_owned()]
            }
        } else if let Some(vs) = v.as_array() {
            vs.iter().map(string).collect::<Check<_>>()?
        } else if v.is_null() || v == "u:" {
            vec![]
        } else {
            vec![string(v)?.replace("\r\n", "\n").replace('\r', "\n")]
        };
        let rect: [f64; 4] =
            serde_json::from_value(obj["/Rect"].clone()).map_err(|_| UNSUPPORTED)?;
        for d in [(rect[0] - rect[2]).abs(), (rect[1] - rect[3]).abs()] {
            if !(1.0..=50000.0).contains(&d) {
                return Err(UNSUPPORTED);
            }
        }
        let max_length = inherited("/MaxLen")
            .as_u64()
            .filter(|&n| n > 0)
            .map(|n| n as usize);
        let comb = kind == Kind::Text && flags & 16777216 != 0;
        if comb && max_length.is_none_or(|n| n > 1000) {
            return Err(UNSUPPORTED);
        }
        let da = string(inherited("/DA")).unwrap_or_default();
        let size = da
            .split_whitespace()
            .collect::<Vec<_>>()
            .windows(2)
            .find_map(|p| {
                if p[1] == "Tf" {
                    p[0].parse::<f64>().ok()
                } else {
                    None
                }
            })
            .filter(|s| (1.0..=200.0).contains(s))
            .unwrap_or(12.);
        let mut label = f["alternativename"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(&name)
            .to_owned();
        if kind == Kind::Radio {
            let option = export
                .strip_prefix('/')
                .and_then(|s| s.parse::<usize>().ok())
                .and_then(|index| string(&inherited("/Opt")[index]).ok())
                .unwrap_or_else(|| export[1..].to_string());
            label = format!("{label} · {option}");
        }
        Ok(Widget {
            name,
            label,
            kind,
            page: f["pageposfrom1"]
                .as_u64()
                .and_then(|p| u32::try_from(p).ok())
                .filter(|&p| p > 0)
                .ok_or(UNSUPPORTED)?,
            rect,
            required: flags & 2 != 0,
            read_only: flags & 1 != 0 || ann & (64 | 128 | 512) != 0,
            value,
            options,
            multiple: f["fieldtype"] == "/Ch" && flags & 2097152 != 0,
            export,
            max_length,
            comb,
            size,
            align: f["quadding"].as_u64().unwrap_or(0),
            annotation,
            field,
        })
    }
}

impl Form {
    fn patch(&self, changes: &Changes, cancel: &AtomicBool) -> Result<Value> {
        if changes.len() > self.widgets.len() || changes.values().any(|vs| vs.len() > 8000) {
            return Err(LIMIT.into());
        }
        let mut writer = Writer::new(self.last)?;
        let mut updated = BTreeMap::new();
        let mut matched = BTreeSet::new();
        let mut buttons = BTreeSet::new();
        for w in &self.widgets {
            if cancel.load(Ordering::Relaxed) {
                return Err("Cancelled".into());
            }
            let Some(values) = changes.get(&w.name) else {
                continue;
            };
            if w.read_only
                || (!w.multiple && values.len() > 1)
                || values.iter().any(|v| {
                    v.len() > 65536
                        || v.chars()
                            .any(|c| c.is_control() && !(c == '\n' && w.kind == Kind::Multiline))
                        || w.max_length.is_some_and(|max| v.chars().count() > max)
                })
            {
                return Err("Check the field length and editing permissions.".into());
            }
            matched.insert(&w.name);
            let field = updated
                .entry(&w.field)
                .or_insert_with(|| self.objects[&w.field].clone());
            if matches!(w.kind, Kind::Radio | Kind::Checkbox) {
                let on = values.first() == Some(&w.export);
                if on {
                    buttons.insert(&w.name);
                }
                field["/V"] = json!(values.first().map_or("/Off", String::as_str));
                let widget = updated
                    .entry(&w.annotation)
                    .or_insert_with(|| self.objects[&w.annotation].clone());
                widget["/AS"] = json!(if on { &w.export } else { "/Off" });
            } else {
                if matches!(w.kind, Kind::Dropdown | Kind::List) {
                    let indices: Vec<_> = w
                        .options
                        .iter()
                        .enumerate()
                        .filter_map(|(i, (v, _))| values.contains(v).then_some(i))
                        .collect();
                    if indices.len() != values.len() {
                        return Err("Choose a listed option.".into());
                    }
                    field["/I"] = json!(indices);
                }
                let strings: Vec<_> = values.iter().map(|s| format!("u:{s}")).collect();
                if w.multiple {
                    field["/V"] = json!(strings)
                } else {
                    field["/V"] = json!(strings.first().map_or("u:", String::as_str))
                }
                let widget = updated
                    .entry(&w.annotation)
                    .or_insert_with(|| self.objects[&w.annotation].clone());
                let ap = writer.appearance(w, widget, values)?;
                widget["/AP"] = json!({"/N":ap});
            }
        }
        if matched.len() != changes.len()
            || self.widgets.iter().any(|w| {
                !w.export.is_empty()
                    && changes.get(&w.name).is_some_and(|v| !v.is_empty())
                    && !buttons.contains(&w.name)
            })
        {
            return Err("Unknown field or button value.".into());
        }
        for (r, object) in updated {
            writer.objects[format!("obj:{r}")] = json!({"value":object});
        }
        Ok(writer.finish())
    }

    fn verify(&self, other: &Self, changes: &Changes) -> Result<()> {
        if self.widgets.len() != other.widgets.len() || self.partial != other.partial {
            return Err(VERIFY.into());
        }
        for (w, out) in self.widgets.iter().zip(&other.widgets) {
            let expected = changes.get(&w.name).unwrap_or(&w.value);
            if w.name != out.name
                || w.page != out.page
                || w.kind != out.kind
                || w.rect != out.rect
                || w.read_only != out.read_only
                || w.required != out.required
                || w.options != out.options
                || expected != &out.value
                || w.export != out.export
            {
                return Err(VERIFY.into());
            }
            if changes.contains_key(&w.name) {
                let obj = &other.objects[&out.annotation];
                if w.export.is_empty() {
                    if !obj["/AP"]["/N"].is_string() {
                        return Err(VERIFY.into());
                    }
                } else if obj["/AS"]
                    != if expected.first() == Some(&w.export) {
                        &w.export
                    } else {
                        "/Off"
                    }
                {
                    return Err(VERIFY.into());
                }
            }
        }
        Ok(())
    }
}

impl Document {
    pub fn fill_form(
        &self,
        changes: &Changes,
        dest: &Path,
        cancel: &AtomicBool,
        stage: impl Fn(&str),
    ) -> Result<u64> {
        let form = self.form.as_ref().ok_or(UNSUPPORTED)?;
        if self.permissions.is_some()
            || self.repaired
            || !dest
                .extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("pdf"))
        {
            return Err("Choose a new PDF for this editable form.".into());
        }
        self.unchanged()?;
        commit(dest, cancel, |path| {
            check_destination_space(path, self.bytes)?;
            stage("Preparing filled fields");
            let patch = form.patch(changes, cancel)?;
            stage("Saving fillable copy");
            self.write_patch(&patch, &Rotation::default(), path, cancel)?;
            stage("Checking saved form");
            self.validate(path, cancel)?;
            let output = SourceFile {
                path,
                engine: &self.engine,
                password: None,
            };
            let reopened = reader::inspect(&output, false, cancel)?;
            form.verify(&reopened.form.ok_or(VERIFY)?, changes)?;
            self.unchanged()
        })
    }
}

use std::fmt::Write as _;
const FIT: &str = "Text is too long to fit. Shorten it before saving.";
impl Writer {
    fn appearance(&mut self, w: &Widget, obj: &Value, values: &[String]) -> Result<String> {
        let width = (w.rect[2] - w.rect[0]).abs();
        let height = (w.rect[3] - w.rect[1]).abs();
        // A comb field gives every character an equal cell.
        let cell = width / w.max_length.unwrap_or(1) as f64;
        let available = if w.comb { cell } else { width - 4. };
        let multi = w.kind == Kind::Multiline;
        let mut size = w.size.min((height - 2.) / 1.2);
        let text = if w.comb {
            let mut chars = Vec::new();
            for c in values.concat().chars() {
                chars.push(c.to_string());
            }
            chars.join("\n")
        } else if w.options.is_empty() {
            values.join("\n")
        } else {
            w.options
                .iter()
                .filter(|(v, _)| values.contains(v))
                .map(|(_, l)| l.as_str())
                .collect::<Vec<_>>()
                .join("\n")
        };
        let mut content = String::new();
        if let Some(bg) = color(&obj["/MK"]["/BG"], false) {
            writeln!(content, "{bg} 0 0 {width} {height} re f").unwrap();
        }
        if let Some(bc) = color(&obj["/MK"]["/BC"], true) {
            let bw = obj["/BS"]["/W"]
                .as_f64()
                .unwrap_or(1.)
                .clamp(0., width.min(height));
            if bw > 0. {
                writeln!(
                    content,
                    "{bc} {bw} w {} {} {} {} re S",
                    bw / 2.,
                    bw / 2.,
                    width - bw,
                    height - bw
                )
                .unwrap();
            }
        }
        let mut resources = json!({});
        if !text.is_empty() {
            self.remaining = self.remaining.checked_sub(text.len()).ok_or(LIMIT)?;
            let lines = loop {
                if size < 4. || available <= 0. {
                    return Err(format!("{} · {FIT}", w.name));
                }
                let lines = self
                    .lines(
                        &text,
                        if multi {
                            available / size
                        } else {
                            f64::INFINITY
                        },
                    )
                    .map_err(|e| format!("{} · {e}", w.name))?;
                let longest = lines.iter().map(|(_, n)| *n).fold(0., f64::max);
                let rows = if w.comb { 1 } else { lines.len() };
                if longest * size <= available && rows as f64 * size * 1.2 <= height - 1. {
                    break lines;
                }
                size *= 0.9;
            };
            resources = json!({"/Font":{"/Folio":self.font}});
            writeln!(
                content,
                "/Tx BMC q 0 0 {width} {height} re W n BT 0 g /Folio {size:.4} Tf"
            )
            .unwrap();
            let mut y = if multi || w.kind == Kind::List {
                height - size - 1.
            } else {
                (height - size * 0.72) / 2.
            };
            // Alignment decides which of the cells a shorter value fills.
            let first = match (w.comb, w.align) {
                (true, 1) => (w.max_length.unwrap_or(0) - lines.len()) / 2,
                (true, 2) => w.max_length.unwrap_or(0) - lines.len(),
                _ => 0,
            };
            for (i, (hex, n)) in lines.into_iter().enumerate() {
                if w.comb {
                    let x = (first + i) as f64 * cell + (cell - size * n) / 2.;
                    writeln!(content, "1 0 0 1 {x:.4} {y:.4} Tm <{hex}> Tj").unwrap();
                    continue;
                }
                let x = match w.align {
                    1 => (width - size * n) / 2.,
                    2 => width - 2. - size * n,
                    _ => 2.,
                };
                writeln!(content, "1 0 0 1 {x:.4} {y:.4} Tm <{hex}> Tj").unwrap();
                y -= size * 1.2;
            }
            content.push_str("ET Q EMC\n");
        }
        self.remaining = self.remaining.checked_sub(content.len()).ok_or(LIMIT)?;
        Ok(self.stream(json!({"/Type":"/XObject","/Subtype":"/Form","/BBox":[0,0,width,height],"/Resources":resources}),content.as_bytes()))
    }
}

fn color(v: &Value, stroke: bool) -> Option<String> {
    let a = v.as_array()?;
    let op = match a.len() {
        1 => "g",
        3 => "rg",
        4 => "k",
        _ => return None,
    };
    let mut result = String::new();
    for x in a {
        write!(result, "{:.4} ", x.as_f64()?.clamp(0., 1.)).ok()?
    }
    result.push_str(if stroke {
        match op {
            "g" => "G",
            "rg" => "RG",
            _ => "K",
        }
    } else {
        op
    });
    Some(result)
}
