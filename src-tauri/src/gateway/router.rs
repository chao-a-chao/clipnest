// 路由与跨请求状态：模型别名 → 渠道顺序（粘性优先 → 配置顺序 → 冷却过滤），
// 以及用量耗尽冷却标记与 response_id → 渠道粘性映射（容量 1024、过期 24 小时）。
use crate::gateway::config::{ChannelRuntime, Snapshot};
use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};

pub const QUOTA_COOLDOWN: Duration = Duration::from_secs(300);
const RESPONSE_MAP_CAPACITY: usize = 1024;
const RESPONSE_MAP_TTL: Duration = Duration::from_secs(24 * 60 * 60);

/// 有状态请求（携带 previous_response_id）的切换策略。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Statefulness {
    /// 普通无状态请求：允许按顺序故障切换。
    Stateless,
    /// 命中 response_id 映射：固定路由到上次成功的渠道，不可用或失败时不切换。
    Sticky,
    /// 未命中映射：按配置顺序选路，同样不跨渠道切换。
    Unmapped,
}

impl Statefulness {
    pub fn is_stateful(self) -> bool {
        self != Self::Stateless
    }
}

#[derive(Clone, Debug)]
pub enum RouteOutcome {
    Routed {
        alias: String,
        channels: Vec<ChannelRuntime>,
        statefulness: Statefulness,
    },
    ModelNotFound {
        available: Vec<String>,
    },
    NoAvailableChannel {
        alias: String,
        reason: String,
    },
    StatefulChannelUnavailable {
        response_id: String,
    },
}

/// 按别名解析候选渠道：粘性优先 → 配置顺序 → 冷却过滤（全冷却时回退全量）。
pub fn route(
    model: &str,
    previous_response_id: Option<&str>,
    snapshot: &Snapshot,
    cooldown: &CooldownStore,
    response_map: &ResponseChannelMap,
    now: Instant,
) -> RouteOutcome {
    let Some(ids) = snapshot.model_routes.get(model) else {
        return RouteOutcome::ModelNotFound {
            available: snapshot.available_models.clone(),
        };
    };
    let candidates: Vec<ChannelRuntime> = ids
        .iter()
        .filter_map(|id| snapshot.channels.get(id).cloned())
        .collect();
    if candidates.is_empty() {
        return RouteOutcome::NoAvailableChannel {
            alias: model.to_string(),
            reason: "模型别名未绑定可用渠道".into(),
        };
    }

    if let Some(previous) = previous_response_id.filter(|value| !value.is_empty()) {
        if let Some(mapped) = response_map.channel_id(previous, now) {
            if let Some(channel) = candidates.iter().find(|channel| channel.id == mapped) {
                let upstream = snapshot
                    .upstream_model(model, &channel.id)
                    .unwrap_or_default();
                if !cooldown.is_cooling_down(&channel.id, &upstream, now) {
                    return RouteOutcome::Routed {
                        alias: model.to_string(),
                        channels: vec![channel.clone()],
                        statefulness: Statefulness::Sticky,
                    };
                }
            }
            // 映射渠道已禁用、冷却或不再属于该别名：诚实报错，不静默切到不认识该 ID 的渠道。
            return RouteOutcome::StatefulChannelUnavailable {
                response_id: previous.to_string(),
            };
        }
        let ordered = ordered_candidates(candidates, model, snapshot, cooldown, now);
        return RouteOutcome::Routed {
            alias: model.to_string(),
            channels: ordered,
            statefulness: Statefulness::Unmapped,
        };
    }

    let ordered = ordered_candidates(candidates, model, snapshot, cooldown, now);
    RouteOutcome::Routed {
        alias: model.to_string(),
        channels: ordered,
        statefulness: Statefulness::Stateless,
    }
}

fn ordered_candidates(
    candidates: Vec<ChannelRuntime>,
    alias: &str,
    snapshot: &Snapshot,
    cooldown: &CooldownStore,
    now: Instant,
) -> Vec<ChannelRuntime> {
    let available: Vec<ChannelRuntime> = candidates
        .iter()
        .filter(|channel| {
            let upstream = snapshot
                .upstream_model(alias, &channel.id)
                .unwrap_or_default();
            !cooldown.is_cooling_down(&channel.id, &upstream, now)
        })
        .cloned()
        .collect();
    // 全部渠道都在冷却窗口时跳过冷却过滤，按正常顺序尝试，避免误杀已重置配额的上游。
    if available.is_empty() {
        candidates
    } else {
        available
    }
}

// ---------- 配额冷却 ----------

pub struct CooldownStore {
    until: Mutex<HashMap<String, Instant>>,
    duration: Duration,
}

impl CooldownStore {
    pub fn new(duration: Duration) -> Self {
        Self {
            until: Mutex::new(HashMap::new()),
            duration,
        }
    }

    fn key(channel_id: &str, model: &str) -> String {
        format!("{channel_id}|{model}")
    }

    pub fn mark_quota_exhausted(&self, channel_id: &str, model: &str, now: Instant) {
        let mut until = self.until.lock().unwrap();
        until.insert(Self::key(channel_id, model), now + self.duration);
    }

    pub fn is_cooling_down(&self, channel_id: &str, model: &str, now: Instant) -> bool {
        self.remaining_seconds(channel_id, model, now).is_some()
    }

    pub fn remaining_seconds(&self, channel_id: &str, model: &str, now: Instant) -> Option<u64> {
        let mut until = self.until.lock().unwrap();
        let key = Self::key(channel_id, model);
        let expiry = *until.get(&key)?;
        if expiry <= now {
            until.remove(&key);
            return None;
        }
        Some(expiry.duration_since(now).as_secs() + 1)
    }

}

impl Default for CooldownStore {
    fn default() -> Self {
        Self::new(QUOTA_COOLDOWN)
    }
}

// ---------- response_id → 渠道粘性映射 ----------

#[derive(Default)]
struct ResponseMapInner {
    entries: HashMap<String, (String, Instant, u64)>,
    clock: u64,
}

#[derive(Default)]
pub struct ResponseChannelMap {
    inner: Mutex<ResponseMapInner>,
}

impl ResponseChannelMap {
    pub fn record(&self, response_id: &str, channel_id: &str, now: Instant) {
        if response_id.is_empty() {
            return;
        }
        let mut inner = self.inner.lock().unwrap();
        inner.clock += 1;
        let clock = inner.clock;
        inner.entries.insert(
            response_id.to_string(),
            (channel_id.to_string(), now, clock),
        );
        // 过期清理 + 容量淘汰（最久未更新的一条）
        inner
            .entries
            .retain(|_, (_, recorded_at, _)| now.duration_since(*recorded_at) < RESPONSE_MAP_TTL);
        while inner.entries.len() > RESPONSE_MAP_CAPACITY {
            let oldest = inner
                .entries
                .iter()
                .min_by_key(|(_, (_, _, clock))| *clock)
                .map(|(key, _)| key.clone());
            match oldest {
                Some(key) => {
                    inner.entries.remove(&key);
                }
                None => break,
            }
        }
    }

    pub fn channel_id(&self, response_id: &str, now: Instant) -> Option<String> {
        if response_id.is_empty() {
            return None;
        }
        let mut inner = self.inner.lock().unwrap();
        match inner.entries.get(response_id) {
            Some((channel_id, recorded_at, _)) => {
                if now.duration_since(*recorded_at) < RESPONSE_MAP_TTL {
                    Some(channel_id.clone())
                } else {
                    inner.entries.remove(response_id);
                    None
                }
            }
            None => None,
        }
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.inner.lock().unwrap().entries.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gateway::config::{
        build_snapshot, AuthHeaderStyle, Channel, GatewayConfig, ModelBinding, ModelRoute,
        ProtocolMode, ProxyConfig, Secrets,
    };

    fn snapshot(channels: &[(&str, &str, bool)], routes: &[(&str, &[(&str, Option<&str>)])]) -> Snapshot {
        let config = GatewayConfig {
            channels: channels
                .iter()
                .map(|(id, name, enabled)| Channel {
                    id: id.to_string(),
                    name: name.to_string(),
                    base_url: format!("https://{id}.example/v1"),
                    models: vec![format!("{id}-main")],
                    auth_header: AuthHeaderStyle::Bearer,
                    enabled: *enabled,
                    protocol_mode: ProtocolMode::Auto,
                    proxy: ProxyConfig::default(),
                })
                .collect(),
            models: routes
                .iter()
                .map(|(alias, bindings)| ModelRoute {
                    alias: alias.to_string(),
                    bindings: bindings
                        .iter()
                        .map(|(id, model)| ModelBinding {
                            channel_id: id.to_string(),
                            upstream_model: model.map(str::to_string),
                        })
                        .collect(),
                })
                .collect(),
            ..GatewayConfig::default()
        };
        build_snapshot(&config, &Secrets::default())
    }

    #[test]
    fn routes_in_configured_order_and_filters_disabled() {
        let snap = snapshot(
            &[("a", "A", true), ("b", "B", true), ("c", "C", false)],
            &[("m", &[("a", None), ("b", None), ("c", None)])],
        );
        let cooldown = CooldownStore::default();
        let map = ResponseChannelMap::default();
        let now = Instant::now();
        match route("m", None, &snap, &cooldown, &map, now) {
            RouteOutcome::Routed { channels, statefulness, .. } => {
                assert_eq!(channels.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), vec!["a", "b"]);
                assert_eq!(statefulness, Statefulness::Stateless);
            }
            other => panic!("unexpected {other:?}"),
        }
        assert!(matches!(route("missing", None, &snap, &cooldown, &map, now), RouteOutcome::ModelNotFound { .. }));
    }

    #[test]
    fn quota_cooldown_skips_channel_but_falls_back_when_all_cooling() {
        let snap = snapshot(
            &[("a", "A", true), ("b", "B", true)],
            &[("m", &[("a", None), ("b", None)])],
        );
        let cooldown = CooldownStore::default();
        let map = ResponseChannelMap::default();
        let now = Instant::now();
        cooldown.mark_quota_exhausted("a", "a-main", now);
        assert!(cooldown.is_cooling_down("a", "a-main", now));
        // 模型级冷却：同渠道其他模型不受影响
        assert!(!cooldown.is_cooling_down("a", "other-model", now));
        match route("m", None, &snap, &cooldown, &map, now) {
            RouteOutcome::Routed { channels, .. } => {
                assert_eq!(channels.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), vec!["b"]);
            }
            other => panic!("unexpected {other:?}"),
        }
        cooldown.mark_quota_exhausted("b", "b-main", now);
        match route("m", None, &snap, &cooldown, &map, now) {
            RouteOutcome::Routed { channels, .. } => {
                assert_eq!(channels.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), vec!["a", "b"]);
            }
            other => panic!("unexpected {other:?}"),
        }
        assert!(cooldown.remaining_seconds("a", "a-main", now).is_some());
        // 冷却到期自动恢复
        let later = now + QUOTA_COOLDOWN + Duration::from_secs(1);
        assert!(!cooldown.is_cooling_down("a", "a-main", later));
    }

    #[test]
    fn sticky_response_map_prefers_mapped_channel_and_reports_unavailable() {
        let snap = snapshot(
            &[("a", "A", true), ("b", "B", true)],
            &[("m", &[("a", None), ("b", None)])],
        );
        let cooldown = CooldownStore::default();
        let map = ResponseChannelMap::default();
        let now = Instant::now();
        map.record("resp_1", "b", now);
        match route("m", Some("resp_1"), &snap, &cooldown, &map, now) {
            RouteOutcome::Routed { channels, statefulness, .. } => {
                assert_eq!(channels.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), vec!["b"]);
                assert_eq!(statefulness, Statefulness::Sticky);
            }
            other => panic!("unexpected {other:?}"),
        }
        // 映射渠道冷却 → 502，不静默切换
        cooldown.mark_quota_exhausted("b", "b-main", now);
        assert!(matches!(
            route("m", Some("resp_1"), &snap, &cooldown, &map, now),
            RouteOutcome::StatefulChannelUnavailable { .. }
        ));
        // 未命中映射：按顺序选路但不切换
        match route("m", Some("resp_unknown"), &snap, &cooldown, &map, now) {
            RouteOutcome::Routed { channels, statefulness, .. } => {
                assert_eq!(channels.first().map(|c| c.id.as_str()), Some("a"));
                assert_eq!(statefulness, Statefulness::Unmapped);
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn response_map_is_lru_bounded_and_expires_after_a_day() {
        let map = ResponseChannelMap::default();
        let now = Instant::now();
        for i in 0..1030 {
            map.record(&format!("r{i}"), "a", now);
        }
        assert_eq!(map.len(), 1024);
        // 最早的记录已被淘汰，最新的仍在
        assert!(map.channel_id("r0", now).is_none());
        assert_eq!(map.channel_id("r1029", now).as_deref(), Some("a"));
        let later = now + Duration::from_secs(24 * 60 * 60 + 1);
        assert!(map.channel_id("r1029", later).is_none());
    }
}
