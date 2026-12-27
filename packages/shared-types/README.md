# shared-types

TypeScript contracts for the JSON exchanged between `apps/web`, `apps/gateway`, and `apps/ai-service`.

- Wire format is snake_case. The Python service, its Pydantic schemas, the Postgres columns, and these types use the same field names so nobody maintains a translation layer.
- Timestamps are ISO 8601 in UTC.
- Risk classes are integers: `0` nominal, `1` watch, `2` severe. The UI renders the label from `RISK_CLASS_LABELS`.
- `pytorch_score` and `rule_baseline_score` are in `[0, 1]`. `pytorch_score` is the model probability that the upcoming 12-hour window is watch or severe. `rule_baseline_score` is the graded rule baseline output for the same window end.
- Type changes land here first, then in `apps/ai-service/app/schemas.py`.
