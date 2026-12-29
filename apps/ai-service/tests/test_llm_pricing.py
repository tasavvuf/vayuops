from datetime import UTC, date, datetime

import pytest

from app.llm.pricing import (
    UnknownModelPricingError,
    estimate_cost_usd,
    price_for,
    provider_for,
)


def test_gemini_flash_price_changes_on_scheduled_date() -> None:
    before = estimate_cost_usd(
        "gemini-3.8-flash",
        1_000_000,
        1_000_000,
        at=date(2026, 12, 31),
    )
    after = estimate_cost_usd(
        "gemini-3.8-flash",
        1_000_000,
        1_000_000,
        at=date(2027, 1, 1),
    )
    assert before == pytest.approx(4.50)
    assert after == pytest.approx(9.00)
    assert price_for("gemini-3.8-flash", at=date(2027, 1, 2)).note == "scheduled increase"


def test_openai_fallback_cost_and_rounding() -> None:
    # 1,234 input at 0.75/M plus 567 output at 4.50/M
    cost = estimate_cost_usd(
        "gpt-5.4-mini",
        1_234,
        567,
        at=datetime(2026, 12, 29, 12, 0, tzinfo=UTC),
    )
    expected = (1234 * 0.75 + 567 * 4.50) / 1_000_000
    assert cost == pytest.approx(expected, abs=1e-6)
    assert cost == round(cost, 6)
    assert estimate_cost_usd("gpt-5.4-mini", 0, 0) == 0.0


def test_legacy_gemini_ids_use_routed_model_rates() -> None:
    routed_flash = price_for("gemini-2.5-flash", at=date(2026, 12, 29))
    assert float(routed_flash.input_usd_per_million) == 0.30
    routed_pro = price_for("gemini-2.5-pro", at=date(2026, 12, 29))
    assert float(routed_pro.output_usd_per_million) == 3.75
    assert routed_pro.note and "gemini-3.8-flash" in routed_pro.note


def test_unknown_or_blank_models_fail_loudly() -> None:
    with pytest.raises(UnknownModelPricingError, match="not-a-real-model"):
        estimate_cost_usd("not-a-real-model", 10, 10, at=date(2026, 12, 29))
    # Known model but a date before the first recorded price entry.
    with pytest.raises(UnknownModelPricingError):
        price_for("gemini-3.8-flash", at=date(2020, 1, 1))
    with pytest.raises(ValueError, match="blank"):
        price_for("   ")


def test_negative_tokens_are_rejected() -> None:
    with pytest.raises(ValueError, match="negative"):
        estimate_cost_usd("gemini-3.8-flash", -1, 10)


def test_provider_inference() -> None:
    assert provider_for("gemini-3.8-flash") == "gemini"
    assert provider_for("GPT-5.4-MINI") == "openai"
    assert provider_for("gemini-3.8-flash") == provider_for("  GEMINI-3.8-FLASH ")
