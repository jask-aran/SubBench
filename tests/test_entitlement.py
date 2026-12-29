import json

from subbench.entitlement import _normalise_claude, _normalise_codex


def test_normalise_codex_windows():
    rows = _normalise_codex({
        "rateLimits": {
            "primary": {"usedPercent": 25, "windowDurationMins": 300, "resetsAt": 1780000000},
            "secondary": {"usedPercent": 40, "windowDurationMins": 10080, "resetsAt": 1780500000},
        }
    })
    assert [(row.window, row.used_percent) for row in rows] == [("five_hour", 25.0), ("weekly", 40.0)]


def test_normalise_codex_rounds_reset_time_to_the_minute():
    rows = _normalise_codex({
        "rateLimits": {
            "secondary": {"usedPercent": 40, "windowDurationMins": 10080, "resetsAt": 1780500059},
        }
    })
    assert rows[0].resets_at.endswith(":00+00:00")


def test_normalise_codex_keeps_same_duration_levels_separate():
    rows = _normalise_codex({
        "rateLimits": {
            "primary": {"usedPercent": 40, "windowDurationMins": 10080, "resetsAt": 1780500000},
            "secondary": {"usedPercent": 40, "windowDurationMins": 10080, "resetsAt": 1780500000},
        }
    })
    # Separate series, but the first keeps the plain name. A provider enabling a second
    # level mid-window would otherwise rename the series already being measured and
    # orphan every observation recorded before the change.
    assert [row.window for row in rows] == ["weekly", "weekly_secondary"]


def test_one_percent_is_not_read_as_all_of_the_limit():
    """1 was taken as a fraction and stored as 100%, on every window that began."""
    rows = _normalise_claude({
        "five_hour": {"utilization": 1.0, "resets_at": "2026-07-27T10:00:00Z"},
        "seven_day": {"utilization": 0.5, "resets_at": "2026-08-01T10:00:00Z"},
    })
    assert [(row.window, row.used_percent) for row in rows] == [("five_hour", 1.0), ("weekly", 0.5)]


def test_claude_plan_is_the_rate_limit_tier_not_the_subscription_family():
    rows = _normalise_claude({
        "five_hour": {"utilization": 0.12, "resets_at": "2026-07-27T10:00:00Z"},
        "subscriptionType": "max",
        "rateLimitTier": "default_claude_max_5x",
    })
    assert rows[0].plan == "max_5x"


def test_generic_ai_tier_uses_the_explicit_pro_subscription():
    rows = _normalise_claude({
        "five_hour": {"utilization": 0.12, "resets_at": "2026-07-27T10:00:00Z"},
        "subscriptionType": "pro",
        "rateLimitTier": "default_claude_ai",
    })
    assert rows[0].plan == "pro"


def test_generic_ai_tier_uses_the_organisation_type_as_fallback():
    rows = _normalise_claude({
        "five_hour": {"utilization": 0.12, "resets_at": "2026-07-27T10:00:00Z"},
        "organizationType": "claude_pro",
        "organizationRateLimitTier": "default_claude_ai",
    })
    assert rows[0].plan == "pro"


def test_organization_tier_wins_when_the_login_tier_lags():
    rows = _normalise_claude({
        "five_hour": {"utilization": 0.12, "resets_at": "2026-07-27T10:00:00Z"},
        "rateLimitTier": "default_claude_max_5x",
        "organizationRateLimitTier": "default_claude_max_20x",
    })
    assert rows[0].plan == "max_20x"


def test_a_claude_tier_beats_a_stale_declaration(monkeypatch):
    from subbench import entitlement as module

    monkeypatch.setattr(module, "collect_claude", lambda: module._normalise_claude({
        "five_hour": {"utilization": 0.12, "resets_at": "2026-07-27T10:00:00Z"},
        "rateLimitTier": "default_claude_max_5x",
    }))
    monkeypatch.setenv("SUBBENCH_PLAN_CLAUDE", "pro")
    assert module.collect_entitlements("claude")[0].plan == "max_5x"


def test_a_declared_plan_fills_in_for_a_provider_that_reports_none(monkeypatch):
    """Claude's usage endpoint returns meters and nothing about the subscription."""
    from subbench import entitlement as module

    monkeypatch.setattr(module, "collect_claude", lambda: [
        module.EntitlementWindow(
            provider="claude", window="weekly", used_percent=4.0,
            resets_at=None, duration_minutes=10080, source="test", plan=None,
        )
    ])
    monkeypatch.setenv("SUBBENCH_PLAN_CLAUDE", "pro")
    assert module.collect_entitlements("claude")[0].plan == "pro"


def test_a_reported_plan_always_beats_a_declared_one(monkeypatch):
    """A declaration is asserted, not measured, so it never overrides the provider."""
    from subbench import entitlement as module

    monkeypatch.setattr(module, "collect_codex", lambda: [
        module.EntitlementWindow(
            provider="codex", window="weekly", used_percent=4.0,
            resets_at=None, duration_minutes=10080, source="test", plan="plus",
        )
    ])
    monkeypatch.setenv("SUBBENCH_PLAN_CODEX", "pro")
    assert module.collect_entitlements("codex")[0].plan == "plus"
