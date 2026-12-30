//! Plugin-driven upstream lines and mirror discovery.

mod mirror;
mod probe;

#[allow(unused_imports)]
pub use mirror::{
    fixed, is_fixed, is_trusted_mirror, mirrors, trusted_mirrors_snapshot, verify_published_origin,
};
#[allow(unused_imports)]
pub use probe::{auto_pick, health, probe, try_main, Hit};

#[cfg(test)]
mod tests {
    use super::probe::{auto_candidates, auto_fallback_candidates, healthy_video_data, pick_from_hits, Hit};
    use serde_json::{json, Value};

    #[test]
    fn health_requires_real_unwrapped_feed_data() {
        let valid = json!({"items": [{"id": 12, "title": "video"}], "pagination": {"page": 1, "pages": 2, "size": 1, "total": 2}});
        assert!(healthy_video_data(&valid));
        assert!(healthy_video_data(&json!({"ok": true})));
        assert!(healthy_video_data(
            &json!({"items": [], "pagination": {"page": 1, "pages": 0, "size": 1, "total": 0}})
        ));
        for invalid in [
            Value::Null,
            json!("<html>200 OK</html>"),
            json!({}),
            json!({"status": 0, "msg": "denied"}),
            json!({"status": 1, "data": valid}),
            json!({"items": []}),
            json!({"items": [{}], "pagination": {"page": 1, "pages": 1, "size": 1, "total": 1}}),
        ] {
            assert!(!healthy_video_data(&invalid), "{invalid}");
        }
    }

    fn hit(url: &str, ok: bool, ms: u64) -> Hit {
        Hit {
            tier: "mirror",
            url: url.into(),
            ok,
            reachable: true,
            ms,
            status: Some(200),
            error: None,
        }
    }

    #[test]
    fn all_down_never_returns_a_line_to_switch_to() {
        for hits in [vec![], vec![hit("https://bad.example", false, 1)]] {
            let selected = pick_from_hits(&hits);
            assert_eq!(selected["reason"], "all-down");
            assert_eq!(selected["base"], "");
            assert_eq!(selected["tier"], "none");
        }
        let selected = pick_from_hits(&[
            hit("https://html.example", false, 1),
            hit("https://slow.example", true, 20),
            hit("https://fast.example", true, 8),
        ]);
        assert_eq!(selected["base"], "https://fast.example");
    }

    #[test]
    fn auto_candidates_require_trusted_published_origins() {
        let items = [
            json!({"url": "https://landing.example"}),
            json!({"url": "https://published.example"}),
            json!({"url": "https://untrusted.example"}),
            json!({"url": "https://published.example"}),
        ];
        let candidates = auto_candidates(&items, "https://restored.example", |origin| {
            origin == "https://published.example"
        });
        assert_eq!(candidates, ["https://published.example"]);
        assert!(auto_candidates(&[], "https://restored.example", |_| true).is_empty());
    }

    #[test]
    fn auto_fallback_candidates_balance_fixed_and_trusted_mirrors() {
        let origins = ["https://Main.example", "https://main.example", "https://b1.example", "https://b2.example"].map(String::from);
        assert_eq!(auto_fallback_candidates(&origins, &[], "https://b2.example", |_| true), ["https://b2.example", "https://b1.example"]);
        let many: Vec<String> = (0..13).map(|i| format!("https://f{i}.example")).collect();
        let items = [json!({"url": "https://m1.example"}), json!({"url": "https://m2.example"}), json!({"url": "https://m3.example"})];
        let mixed = auto_fallback_candidates(&many, &items, "https://m2.example", |_| true);
        assert_eq!(mixed.len(), 10);
        assert_eq!(mixed[0], "https://m2.example");
        assert!(["https://m1.example", "https://m3.example"].iter().all(|m| mixed.iter().any(|u| u == m)));
        assert!(!mixed.iter().any(|u| u == "https://f0.example"));
    }
}
