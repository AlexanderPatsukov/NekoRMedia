//! The Assistant's hands on a page: clicks, typing, keys and the wheel turned into DevTools input events
//! (`Input.dispatchMouseEvent`, `Input.insertText`, `Input.dispatchKeyEvent`). The page takes them as the person's own,
//! so a click may open a window and forms work. Only these three methods are ever sent.

use serde::Deserialize;
use serde_json::{json, Value};

/// One step, in the page's CSS pixels from the top left of what shows.
#[derive(Deserialize, Debug, Clone)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Step {
    Click {
        x: f64,
        y: f64,
        #[serde(default)]
        button: Option<String>,
        #[serde(default)]
        count: Option<u32>,
    },
    Move {
        x: f64,
        y: f64,
    },
    Text {
        text: String,
    },
    Keys {
        keys: String,
    },
    /// keys pressed and left held (a game moves while an arrow is down); `Up` lets them go
    Down {
        keys: String,
    },
    Up {
        keys: String,
    },
    Wheel {
        x: f64,
        y: f64,
        dx: f64,
        dy: f64,
    },
}

/// One key with what is held with it.
#[derive(Debug, PartialEq, Clone)]
pub struct Key {
    pub modifiers: u32,
    pub key: String,
    pub code: String,
    pub vk: u32,
    pub text: String,
    /// an editing command the page's box runs for it (Ctrl+A selects all)
    pub command: Option<&'static str>,
}

const ALT: u32 = 1;
const CTRL: u32 = 2;
const META: u32 = 4;
const SHIFT: u32 = 8;

/// The named keys: (names, key, code, virtual key, text).
const NAMED: &[(&[&str], &str, &str, u32, &str)] = &[
    (&["enter", "return"], "Enter", "Enter", 13, "\r"),
    (&["tab"], "Tab", "Tab", 9, ""),
    (&["escape", "esc"], "Escape", "Escape", 27, ""),
    (&["backspace"], "Backspace", "Backspace", 8, ""),
    (&["delete", "del"], "Delete", "Delete", 46, ""),
    (&["space", " "], " ", "Space", 32, " "),
    (&["arrowup", "up"], "ArrowUp", "ArrowUp", 38, ""),
    (&["arrowdown", "down"], "ArrowDown", "ArrowDown", 40, ""),
    (&["arrowleft", "left"], "ArrowLeft", "ArrowLeft", 37, ""),
    (&["arrowright", "right"], "ArrowRight", "ArrowRight", 39, ""),
    (&["home"], "Home", "Home", 36, ""),
    (&["end"], "End", "End", 35, ""),
    (&["pageup", "pgup"], "PageUp", "PageUp", 33, ""),
    (&["pagedown", "pgdn"], "PageDown", "PageDown", 34, ""),
];

/// "Ctrl+A", "Shift+Tab", "Enter", "Tab Tab Enter": the keys pressed one after another (space or comma between them).
pub fn parse_keys(s: &str) -> Result<Vec<Key>, String> {
    let mut out = Vec::new();
    for combo in s.split([' ', ',']).filter(|c| !c.is_empty()) {
        let parts: Vec<&str> = combo.split('+').collect();
        let (last, held) = parts.split_last().ok_or("no key")?;
        let mut modifiers = 0;
        for m in held {
            modifiers |= match m.to_ascii_lowercase().as_str() {
                "ctrl" | "control" => CTRL,
                "shift" => SHIFT,
                "alt" => ALT,
                "meta" | "win" | "cmd" => META,
                other => return Err(format!("unknown key {other}")),
            };
        }
        let name = last.to_ascii_lowercase();
        let mut k = if let Some(&(_, key, code, vk, text)) = NAMED.iter().find(|n| n.0.contains(&name.as_str())) {
            Key { modifiers, key: key.into(), code: code.into(), vk, text: text.into(), command: None }
        } else if let Some(n) = name.strip_prefix('f').and_then(|n| n.parse::<u32>().ok()).filter(|n| (1..=12).contains(n)) {
            Key { modifiers, key: format!("F{n}"), code: format!("F{n}"), vk: 111 + n, text: String::new(), command: None }
        } else {
            let mut ch = last.chars();
            let (Some(c), None) = (ch.next(), ch.next()) else { return Err(format!("unknown key {last}")) };
            let up = c.to_ascii_uppercase();
            let code = if c.is_ascii_alphabetic() {
                format!("Key{up}")
            } else if c.is_ascii_digit() {
                format!("Digit{c}")
            } else {
                String::new()
            };
            let vk = if c.is_ascii_alphanumeric() { up as u32 } else { 0 };
            let key = if modifiers & SHIFT != 0 { up.to_string() } else { c.to_ascii_lowercase().to_string() };
            Key { modifiers, text: if modifiers & (CTRL | ALT | META) == 0 { key.clone() } else { String::new() }, key, code, vk, command: None }
        };
        if k.modifiers == CTRL {
            k.command = match k.key.as_str() {
                "a" => Some("selectAll"),
                "c" => Some("copy"),
                "x" => Some("cut"),
                "v" => Some("paste"),
                "z" => Some("undo"),
                "y" => Some("redo"),
                _ => None,
            };
        }
        out.push(k);
    }
    if out.is_empty() {
        return Err("no keys".into());
    }
    Ok(out)
}

/// The DevTools calls for one step: (method, params).
pub fn calls(step: &Step) -> Result<Vec<(&'static str, Value)>, String> {
    const M: &str = "Input.dispatchMouseEvent";
    const K: &str = "Input.dispatchKeyEvent";
    Ok(match step {
        Step::Move { x, y } => vec![(M, json!({ "type": "mouseMoved", "x": x, "y": y, "button": "none" }))],
        Step::Click { x, y, button, count } => {
            let b = match button.as_deref() {
                Some("right") => "right",
                Some("middle") => "middle",
                _ => "left",
            };
            let mask = match b {
                "right" => 2,
                "middle" => 4,
                _ => 1,
            };
            let mut v = vec![(M, json!({ "type": "mouseMoved", "x": x, "y": y, "button": "none" }))];
            // a double click is two presses, the second counted 2
            for n in 1..=count.unwrap_or(1).clamp(1, 3) {
                v.push((M, json!({ "type": "mousePressed", "x": x, "y": y, "button": b, "buttons": mask, "clickCount": n })));
                v.push((M, json!({ "type": "mouseReleased", "x": x, "y": y, "button": b, "buttons": 0, "clickCount": n })));
            }
            v
        }
        Step::Wheel { x, y, dx, dy } => vec![(M, json!({ "type": "mouseWheel", "x": x, "y": y, "deltaX": dx, "deltaY": dy }))],
        Step::Text { text } => vec![("Input.insertText", json!({ "text": text }))],
        Step::Keys { keys } => {
            let mut v = Vec::new();
            for k in parse_keys(keys)? {
                v.push((K, key_down(&k)));
                v.push((K, key_up(&k)));
            }
            v
        }
        Step::Down { keys } => parse_keys(keys)?.iter().map(|k| (K, key_down(k))).collect(),
        // let go in the other order, the way fingers do
        Step::Up { keys } => parse_keys(keys)?.iter().rev().map(|k| (K, key_up(k))).collect(),
    })
}

fn key_down(k: &Key) -> Value {
    let mut down = json!({ "type": if k.text.is_empty() { "rawKeyDown" } else { "keyDown" }, "modifiers": k.modifiers, "key": k.key, "code": k.code, "windowsVirtualKeyCode": k.vk, "nativeVirtualKeyCode": k.vk });
    if !k.text.is_empty() {
        down["text"] = json!(k.text);
        down["unmodifiedText"] = json!(k.text);
    }
    if let Some(c) = k.command {
        down["commands"] = json!([c]);
    }
    down
}

fn key_up(k: &Key) -> Value {
    json!({ "type": "keyUp", "modifiers": k.modifiers, "key": k.key, "code": k.code, "windowsVirtualKeyCode": k.vk, "nativeVirtualKeyCode": k.vk })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_are_read() {
        let k = parse_keys("Ctrl+A").unwrap();
        assert_eq!(k.len(), 1);
        assert_eq!((k[0].modifiers, k[0].key.as_str(), k[0].code.as_str(), k[0].vk, k[0].command), (CTRL, "a", "KeyA", 65, Some("selectAll")));
        assert!(k[0].text.is_empty());
        let k = parse_keys("Tab Shift+Tab, Enter").unwrap();
        assert_eq!(k.iter().map(|x| (x.key.as_str(), x.modifiers)).collect::<Vec<_>>(), vec![("Tab", 0), ("Tab", SHIFT), ("Enter", 0)]);
        assert_eq!(k[2].text, "\r");
        assert_eq!(parse_keys("F5").unwrap()[0].vk, 116);
        assert_eq!(parse_keys("x").unwrap()[0].text, "x");
        assert!(parse_keys("Hyper+Q").is_err());
        assert!(parse_keys("Hello").is_err());
        assert!(parse_keys("  ").is_err());
    }

    #[test]
    fn steps_become_input_events_only() {
        let c = calls(&Step::Click { x: 10.0, y: 20.0, button: None, count: Some(2) }).unwrap();
        assert_eq!(c.len(), 5);
        assert_eq!(c[0].1["type"], "mouseMoved");
        assert_eq!(c[3].1["clickCount"], 2);
        let k = calls(&Step::Keys { keys: "Enter".into() }).unwrap();
        assert_eq!(k[0].1["type"], "keyDown");
        assert_eq!(k[0].1["text"], "\r");
        assert_eq!(k[1].1["type"], "keyUp");
        // held keys: all down, then all up in the other order
        let d = calls(&Step::Down { keys: "ArrowRight ArrowUp".into() }).unwrap();
        assert_eq!(d.iter().map(|c| (c.1["type"].as_str().unwrap(), c.1["key"].as_str().unwrap())).collect::<Vec<_>>(), vec![("rawKeyDown", "ArrowRight"), ("rawKeyDown", "ArrowUp")]);
        let u = calls(&Step::Up { keys: "ArrowRight ArrowUp".into() }).unwrap();
        assert_eq!(u.iter().map(|c| (c.1["type"].as_str().unwrap(), c.1["key"].as_str().unwrap())).collect::<Vec<_>>(), vec![("keyUp", "ArrowUp"), ("keyUp", "ArrowRight")]);
        let t = calls(&Step::Text { text: "котик".into() }).unwrap();
        assert_eq!(t[0], ("Input.insertText", json!({ "text": "котик" })));
        let all = [Step::Move { x: 0.0, y: 0.0 }, Step::Wheel { x: 1.0, y: 1.0, dx: 0.0, dy: 300.0 }, Step::Keys { keys: "Ctrl+V".into() }];
        for s in &all {
            assert!(calls(s).unwrap().iter().all(|(m, _)| m.starts_with("Input.")));
        }
    }
}
