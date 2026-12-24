use crate::{
    dyn200::{self, Decoder, Recorder},
    mat_v5::Mat,
    rtm, Res,
};
use serde::{Deserialize, Serialize};
use std::f64::consts::TAU;
use std::{fs, path::Path};
#[derive(Clone, Serialize, Deserialize, Default, Debug)]
pub struct Point {
    pub t: f64,
    pub rpm: Option<f64>,
    #[serde(default)]
    pub tail: bool,
    #[serde(default)]
    pub meter_valid: bool,
    pub target: f64,
    pub torque: f64,
    pub power: f64,
    pub shaft: f64,
    pub phase: [f64; 3],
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
pub struct Bench {
    pub gains: [f64; 2],
    pub rpm: f64,
    integral: f64,
    angle: f64,
    pub tick: u32,
    pub recorder: Recorder,
    pub decoder: Decoder,
    pub channels: Vec<rtm::Channel>,
}
impl Bench {
    pub fn new(gains: [f64; 2]) -> Self {
        let mut b = Self {
            gains,
            rpm: 0.,
            integral: 0.,
            angle: 0.,
            tick: 0,
            recorder: Recorder::default(),
            decoder: Decoder::new(Default::default()),
            channels: (2..=4)
                .map(|id| rtm::Channel {
                    id,
                    yor: -32.768,
                    yinc: 0.001,
                    xor: -2.,
                    xinc: 0.0001,
                    zero_code: 32768.,
                    mv_a: 100,
                    codes: vec![32768; 20000],
                    ..Default::default()
                })
                .collect(),
        };
        for i in -203..0 {
            for s in b.decoder.feed(&dyn200::frame(0., 0.), i as f64 / 100.) {
                b.recorder.push(s)
            }
        }
        b.recorder.start(0.);
        b
    }
    pub fn tune(&mut self, index: usize, v: f64) -> Res<f64> {
        if !(1..=2).contains(&index) || !v.is_finite() || !(0.0..=100.).contains(&v) {
            return Err("PI 范围 0 … 100".into());
        }
        self.gains[index - 1] = v;
        Ok(self.gains[index - 1])
    }
    pub fn step(&mut self) -> Point {
        let t = self.tick as f64 * 0.01;
        let target = match self.tick {
            0..200 => 0.,
            200..700 => 500.,
            700..1000 => 1000.,
            1000..1200 => (12. - t) * 500.,
            _ => 0.,
        };
        let load = if (500..1000).contains(&self.tick) {
            2.6
        } else {
            0.
        };
        let mut phase = [0.; 3];
        for k in 0..100 {
            let now = t + k as f64 * 0.0001;
            let err = target - self.rpm;
            let p = 0.019 * self.gains[0] * err;
            let u = (p + self.integral).clamp(-9., 9.);
            if u.abs() < 9. || u * err < 0. {
                self.integral = (self.integral + 0.0001 * 0.08 * self.gains[1] * err).clamp(-9., 9.)
            }
            self.rpm += 0.0001 * (760. * (u - load) - 0.48 * self.rpm);
            if t >= 12. {
                self.rpm *= 0.998
            }
            self.angle = if t < 2. {
                1.571 * ((now - 0.30) / 0.40).clamp(0., 1.)
                    - 1.571 * ((now - 0.8) / 0.40).clamp(0., 1.)
            } else {
                self.angle + 0.0001 * self.rpm * TAU * 4. / 60.
            };
            let amps = if t < 2. {
                if now > 0.3 && now < 1.67 {
                    2.
                } else {
                    0.
                }
            } else {
                u
            };
            for (j, c) in self.channels.iter_mut().enumerate() {
                phase[j] = amps * (self.angle - j as f64 * TAU / 3.).cos()
                    + 0.028 * (now * TAU * 1950. + j as f64).sin();
                c.codes.push((32768. + phase[j] * 1000.).round() as u16);
            }
        }
        let mut point = Point {
            meter_valid:true,
            t,
            rpm: Some(self.rpm),
            target,
            phase,
            ..Default::default()
        };
        for s in self.decoder.feed(
            &dyn200::frame(
                load + 0.0004 * self.rpm + 0.02 * (self.angle * 6.).sin(),
                self.rpm,
            ),
            t,
        ) {
            point.torque = s.torque;
            point.power = s.power;
            point.shaft = s.rpm;
            self.recorder.push(s)
        }
        self.tick += 1;
        point
    }
    pub fn finish(&mut self, path: &Path, points: &[Point]) -> Res<()> {
        let stop = self.tick as f64 / 100.;
        for k in 0..=20 {
            for s in self
                .decoder
                .feed(&dyn200::frame(0., self.rpm), stop + k as f64 * 0.01)
            {
                self.recorder.push(s)
            }
        }
        self.recorder
            .save(path, stop, &self.decoder)
            .map_err(|e| e.to_string())?;
        for c in &mut self.channels {
            c.codes.resize(200000, 32768);
            c.points = c.codes.len()
        }
        rtm::write(path, &self.channels, true).map_err(|e| e.to_string())?;
        let mut m = Mat::create(&path.join("speedgoat.mat")).map_err(|e| e.to_string())?;
        for (name, x) in [
            ("time", points.iter().map(|p| p.t).collect::<Vec<_>>()),
            (
                "rpm",
                points.iter().map(|p| p.rpm.unwrap_or_default()).collect(),
            ),
            ("target", points.iter().map(|p| p.target).collect()),
            ("PI", self.gains.to_vec()),
        ] {
            m.doubles(name, &x).map_err(|e| e.to_string())?
        }
        m.finish().map_err(|e| e.to_string())?;
        replay_save(path, points)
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
#[test]
fn full_bench() {
    let now = std::time::Instant::now();
    let mut b = Bench::new([1., 1.]);
    let mut pts = vec![b.step()];
    let elapsed = now.elapsed();
    assert!(elapsed.as_millis() < 100);
    let mut ctrl = Bench::new([1., 1.]);
    ctrl.step();
    let mut diff: f64 = 0.;
    for k in 1..1350 {
        if k == 210 {
            b.tune(1, 0.4).unwrap();
            b.tune(2, 1.7).unwrap();
        }
        pts.push(b.step());
        ctrl.step();
        diff = diff.max((ctrl.rpm - b.rpm).abs());
        if k == 450 {
            assert!(guard(Some(b.rpm), false, false).is_err())
        }
    }
    assert!(diff > 20. && b.rpm.abs() < 10.);
    let path = crate::test_dir("bench");
    b.finish(&path, &pts).unwrap();
    println!(
        "First sample {elapsed:?}, max PI delta {diff:.2} rpm, {} pts",
        pts.len()
    );
    assert!(path.join("data.mat").exists() && path.join("bench_扭矩记录.csv").exists());
    assert_eq!(
        serde_json::from_slice::<Vec<Point>>(&fs::read(path.join("replay.json")).unwrap())
            .unwrap()
            .len(),
        1350
    )
}
