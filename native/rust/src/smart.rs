//! Smart primitives — mirrors `src/smart.ts` exactly (same math, same defaults).
use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Observation {
    pub anomaly: bool,
    pub z_score: f64,
    pub mean: f64,
    pub std_dev: f64,
    pub samples: u64,
    pub warmed_up: bool,
}

#[derive(Debug, Clone, Copy)]
struct Series {
    mean: f64,
    variance: f64,
    count: u64,
}

/// EWMA baseline + z-score anomaly detection per key (host, metric, tenant…).
#[derive(Debug, Clone)]
pub struct BaselineAnomaly {
    series: HashMap<String, Series>,
    alpha: f64,
    warmup: u64,
    z_threshold: f64,
}

impl Default for BaselineAnomaly {
    fn default() -> Self {
        Self::new(0.1, 20, 3.0)
    }
}

impl BaselineAnomaly {
    pub fn new(alpha: f64, warmup: u64, z_threshold: f64) -> Self {
        Self { series: HashMap::new(), alpha, warmup, z_threshold }
    }

    /// Observe a value; verdict is computed BEFORE folding it into the baseline.
    pub fn observe(&mut self, key: &str, value: f64) -> Observation {
        // get_mut first: no key allocation on the hot (existing-series) path.
        if !self.series.contains_key(key) {
            self.series.insert(key.to_owned(), Series { mean: value, variance: 0.0, count: 0 });
        }
        let s = self.series.get_mut(key).expect("series present");
        let std_dev = s.variance.sqrt();
        let z_score = if std_dev > 0.0 { (value - s.mean).abs() / std_dev } else { 0.0 };
        let warmed_up = s.count >= self.warmup;
        let result = Observation {
            anomaly: warmed_up && z_score >= self.z_threshold,
            z_score,
            mean: s.mean,
            std_dev,
            samples: s.count,
            warmed_up,
        };
        let delta = value - s.mean;
        s.mean += self.alpha * delta;
        s.variance = (1.0 - self.alpha) * (s.variance + self.alpha * delta * delta);
        s.count += 1;
        result
    }

    pub fn reset(&mut self, key: Option<&str>) {
        match key {
            Some(k) => {
                self.series.remove(k);
            }
            None => self.series.clear(),
        }
    }

    pub fn keys(&self) -> Vec<&str> {
        self.series.keys().map(String::as_str).collect()
    }
}

/// Disposition learning with Laplace-smoothed confidence (never claims 100%).
#[derive(Debug, Clone, Default)]
pub struct DispositionLearner {
    counts: HashMap<String, HashMap<String, u64>>,
}

impl DispositionLearner {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn record(&mut self, signature: &str, disposition: &str) {
        *self
            .counts
            .entry(signature.to_owned())
            .or_default()
            .entry(disposition.to_owned())
            .or_insert(0) += 1;
    }

    /// Returns (disposition, confidence, samples).
    pub fn suggest(&self, signature: &str) -> Option<(String, f64, u64)> {
        let m = self.counts.get(signature)?;
        if m.is_empty() {
            return None;
        }
        let mut best = "";
        let mut best_count = 0u64;
        let mut total = 0u64;
        for (d, c) in m {
            total += c;
            if *c > best_count {
                best = d;
                best_count = *c;
            }
        }
        let confidence = (best_count + 1) as f64 / (total + m.len() as u64) as f64;
        Some((best.to_owned(), confidence, total))
    }

    pub fn export(&self) -> &HashMap<String, HashMap<String, u64>> {
        &self.counts
    }

    pub fn import(&mut self, data: HashMap<String, HashMap<String, u64>>) {
        self.counts = data;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Route {
    Ai,
    Human,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SeverityDecision {
    pub route: Route,
    pub reason: String,
    pub severity: f64,
    pub confidence: f64,
}

/// Severity routing — Gustavo's rule: AI handles severity 1–6, human takes 7+.
/// Low confidence escalates to human regardless of severity.
#[derive(Debug, Clone, Copy)]
pub struct SeverityRouter {
    ai_max_severity: f64,
    min_confidence: f64,
}

impl Default for SeverityRouter {
    fn default() -> Self {
        Self::new(6.0, 0.6)
    }
}

impl SeverityRouter {
    pub fn new(ai_max_severity: f64, min_confidence: f64) -> Self {
        Self { ai_max_severity, min_confidence }
    }

    pub fn route(&self, severity: f64, confidence: f64) -> SeverityDecision {
        let mk = |route, reason: String| SeverityDecision { route, reason, severity, confidence };
        if !severity.is_finite() {
            return mk(Route::Human, "invalid severity".into());
        }
        if severity > self.ai_max_severity {
            return mk(Route::Human, format!("severity {} > {} (human tier)", fmt_num(severity), fmt_num(self.ai_max_severity)));
        }
        if confidence < self.min_confidence {
            return mk(Route::Human, format!("confidence {:.2} < {}", confidence, fmt_num(self.min_confidence)));
        }
        mk(Route::Ai, format!("severity {} within AI tier 1–{}, confidence ok", fmt_num(severity), fmt_num(self.ai_max_severity)))
    }
}

/// Match JS number-to-string for the values used in reason strings (6, not 6.0).
fn fmt_num(n: f64) -> String {
    if n.fract() == 0.0 && n.abs() < 1e15 {
        format!("{}", n as i64)
    } else {
        format!("{}", n)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn anomaly_warmup_then_spike() {
        let mut a = BaselineAnomaly::default();
        for i in 0..30 {
            let o = a.observe("host", 50.0 + (i % 3) as f64);
            assert!(!o.anomaly, "warmup/normal must not flag: {o:?}");
        }
        let spike = a.observe("host", 500.0);
        assert!(spike.warmed_up && spike.anomaly && spike.z_score >= 3.0, "{spike:?}");
    }

    #[test]
    fn anomaly_first_sample_seeds_mean() {
        let mut a = BaselineAnomaly::default();
        let o = a.observe("k", 42.0);
        assert_eq!(o.mean, 42.0);
        assert_eq!(o.samples, 0);
        assert!(!o.warmed_up && !o.anomaly);
    }

    #[test]
    fn anomaly_keys_are_independent_and_resettable() {
        let mut a = BaselineAnomaly::default();
        a.observe("a", 1.0);
        a.observe("b", 2.0);
        assert_eq!(a.keys().len(), 2);
        a.reset(Some("a"));
        assert_eq!(a.keys(), vec!["b"]);
        a.reset(None);
        assert!(a.keys().is_empty());
    }

    #[test]
    fn disposition_laplace_confidence_never_100() {
        let mut d = DispositionLearner::new();
        assert!(d.suggest("sig").is_none());
        for _ in 0..9 {
            d.record("sig", "benign");
        }
        d.record("sig", "confirmed");
        let (disp, conf, samples) = d.suggest("sig").unwrap();
        assert_eq!(disp, "benign");
        assert_eq!(samples, 10);
        assert!((conf - 10.0 / 12.0).abs() < 1e-12, "{conf}");
        assert!(conf < 1.0);
    }

    #[test]
    fn severity_router_rules() {
        let r = SeverityRouter::default();
        assert_eq!(r.route(1.0, 1.0).route, Route::Ai);
        assert_eq!(r.route(6.0, 0.9).route, Route::Ai);
        assert_eq!(r.route(7.0, 1.0).route, Route::Human);
        assert_eq!(r.route(10.0, 1.0).route, Route::Human);
        assert_eq!(r.route(3.0, 0.5).route, Route::Human); // low confidence escalates
        assert_eq!(r.route(f64::NAN, 1.0).route, Route::Human);
        assert!(r.route(7.0, 1.0).reason.contains("human tier"));
    }
}
