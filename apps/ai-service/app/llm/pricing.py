"""Dated per-token LLM pricing used for cost estimates.

Rates are USD per 1 million tokens on the providers' standard paid tier, checked
against the public pricing pages on 2026-12-29. Provider prices and model ids
move; add a new dated entry when a rate changes instead of editing an old one,
so an estimate stays tied to the date it was made. An unknown model raises
instead of silently reporting zero cost.

Provider notes reflected here:
- Gemini 3.8 Flash and 3.6 Flash cost 0.75/3.75 through 2026-12-31, then
  1.50/7.50 from 2027-01-01.
- Legacy gemini-2.5-flash requests route to Gemini 3.5 Flash-Lite, and
  gemini-2.5-pro routes to Gemini 3.8 Flash, since 2026-12-01.
- OpenAI gpt-5.4-mini and gpt-5.4 are checked at their current list rates.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, date, datetime
from decimal import ROUND_HALF_UP, Decimal
from typing import Literal

Provider = Literal["gemini", "openai"]


class UnknownModelPricingError(ValueError):
    """Raised when a model id has no dated price entry."""

    def __init__(self, model: str, at: date) -> None:
        super().__init__(f"no pricing entry for model {model!r} as of {at.isoformat()}")
        self.model = model
        self.at = at


@dataclass(frozen=True)
class ModelPrice:
    provider: Provider
    model: str
    effective_from: date
    input_usd_per_million: Decimal
    output_usd_per_million: Decimal
    note: str | None = None


def _price(
    provider: Provider,
    model: str,
    effective_from: date,
    input_rate: str,
    output_rate: str,
    note: str | None = None,
) -> ModelPrice:
    return ModelPrice(
        provider=provider,
        model=model,
        effective_from=effective_from,
        input_usd_per_million=Decimal(input_rate),
        output_usd_per_million=Decimal(output_rate),
        note=note,
    )


PRICE_TABLE: tuple[ModelPrice, ...] = (
    # Gemini Developer API
    _price("gemini", "gemini-3.8-flash", date(2026, 9, 2), "0.75", "3.75"),
    _price(
        "gemini",
        "gemini-3.8-flash",
        date(2027, 1, 1),
        "1.50",
        "7.50",
        note="scheduled increase",
    ),
    _price("gemini", "gemini-3.6-flash", date(2026, 7, 21), "0.75", "3.75"),
    _price(
        "gemini",
        "gemini-3.6-flash",
        date(2027, 1, 1),
        "1.50",
        "7.50",
        note="scheduled increase",
    ),
    _price("gemini", "gemini-3.5-flash-lite", date(2026, 7, 21), "0.30", "2.50"),
    _price("gemini", "gemini-3.1-flash-lite", date(2026, 2, 19), "0.25", "1.50"),
    _price("gemini", "gemini-3-flash-preview", date(2026, 2, 19), "0.50", "3.00"),
    _price(
        "gemini",
        "gemini-2.5-flash",
        date(2026, 12, 1),
        "0.30",
        "2.50",
        note="legacy id routed to gemini-3.5-flash-lite",
    ),
    _price(
        "gemini",
        "gemini-2.5-pro",
        date(2026, 12, 1),
        "0.75",
        "3.75",
        note="legacy id routed to gemini-3.8-flash",
    ),
    _price(
        "gemini",
        "gemini-2.5-pro",
        date(2027, 1, 1),
        "1.50",
        "7.50",
        note="legacy id routed to gemini-3.8-flash",
    ),
    # OpenAI API
    _price("openai", "gpt-5.4-mini", date(2026, 12, 29), "0.75", "4.50"),
    _price("openai", "gpt-5.4", date(2026, 12, 29), "2.50", "15.00"),
    _price("openai", "gpt-6-luna", date(2026, 12, 29), "0.10", "0.50"),
    _price("openai", "gpt-6.1-terra", date(2026, 12, 29), "1.00", "5.00"),
    _price("openai", "gpt-6.2-sol", date(2026, 12, 29), "2.00", "10.00"),
)


def normalize_model(model: str) -> str:
    cleaned = model.strip().lower()
    if not cleaned:
        raise ValueError("model id cannot be blank")
    return cleaned


def provider_for(model: str) -> Provider:
    """Infer the provider from the model id used in this repo's env config."""

    cleaned = normalize_model(model)
    if cleaned.startswith("gemini"):
        return "gemini"
    if cleaned.startswith("gpt") or cleaned.startswith("o"):
        return "openai"
    raise UnknownModelPricingError(cleaned, date.today())


def _as_date(at: date | datetime | None) -> date:
    if at is None:
        return datetime.now(UTC).date()
    if isinstance(at, datetime):
        if at.tzinfo is None:
            return at.replace(tzinfo=UTC).date()
        return at.astimezone(UTC).date()
    return at


def price_for(model: str, *, at: date | datetime | None = None) -> ModelPrice:
    """Return the newest price entry effective on ``at`` (UTC today by default)."""

    cleaned = normalize_model(model)
    day = _as_date(at)
    candidates = [
        entry
        for entry in PRICE_TABLE
        if entry.model == cleaned and entry.effective_from <= day
    ]
    if not candidates:
        raise UnknownModelPricingError(cleaned, day)
    return max(candidates, key=lambda entry: entry.effective_from)


def estimate_cost_usd(
    model: str,
    prompt_tokens: int,
    completion_tokens: int,
    *,
    at: date | datetime | None = None,
) -> float:
    """Estimate call cost in USD, rounded to 6 decimal places (DB column scale)."""

    if prompt_tokens < 0 or completion_tokens < 0:
        raise ValueError("token counts cannot be negative")
    price = price_for(model, at=at)
    million = Decimal(1_000_000)
    cost = (
        Decimal(prompt_tokens) * price.input_usd_per_million
        + Decimal(completion_tokens) * price.output_usd_per_million
    ) / million
    return float(cost.quantize(Decimal("0.000001"), rounding=ROUND_HALF_UP))
