use crate::Res;
use serde::{Deserialize, Serialize};
use std::{fs, path::Path};

#[derive(Clone, Serialize, Deserialize, Default, Debug)]
pub struct Point {
    pub t: f64,
    pub rpm: Option<f64>,
    #[serde(default)]
    pub tail: bool,
    #[serde(default)]
    pub meter_valid: bool,
    pub torque: f64,
    pub power: f64,
    pub shaft: f64,
    pub extra: Vec<Option<f64>>,
    pub qpc_s: Option<f64>,
}

pub fn guard(n: Option<f64>, _tail: bool, confirmed: bool) -> Res<()> {
    if confirmed || n.is_some_and(|v| v.is_finite() && v.abs() <= 100.) {
        Ok(())
    } else {
        Err("STOP_LOCKED · 当前转速高于 100 rpm 或未映射实测转速（CPLD 主动短路风险）".into())
    }
}

pub fn replay_save(path: &Path, points: &[Point]) -> Res<()> {
    fs::write(
        path.join("replay.json"),
        serde_json::to_vec(points).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())
}

#[test]
fn interlock() {
    for n in [-500., 500., 100.001, f64::NAN] {
        assert!(guard(Some(n), true, false).is_err())
    }
    for n in [10., -30., 99.9, 100., -100.] {
        guard(Some(n), false, false).unwrap()
    }
    assert!(guard(None, false, false).is_err());
    assert!(guard(None, true, false).is_err());
    guard(Some(500.), false, true).unwrap()
}
