# Monitoring

Prometheus scrapes the backend at `GET /api/v1/health/metrics`
(`backend/src/services/metrics.ts`). Alert rules live in
`prometheus/alerts/slos.yaml`, with `promtool test rules` cases in
`prometheus/alerts/test_slos.yaml`.

## Activity feed indexer (#367)

All series are labelled `contract="<GLOBE_WALLET_CONTRACT_ID>"`.

| Metric | Type | Meaning |
|---|---|---|
| `activity_feed_indexer_current_ledger` | gauge | last processed ledger |
| `activity_feed_indexer_lag_ledgers` | gauge | chain tip minus last processed ledger |
| `activity_feed_indexer_events_total` | counter | contract events committed |
| `activity_feed_indexer_events_per_second` | gauge | throughput over the last poll |
| `activity_feed_indexer_poll_errors_total` | counter | polls that threw |
| `activity_feed_indexer_poll_duration_ms` | histogram | poll duration |
| `activity_feed_indexer_last_success_timestamp_seconds` | gauge | unix time of the last successful poll |

Alerts: `ActivityFeedIndexerLagHigh` (lag > 20 ledgers for 5m),
`ActivityFeedIndexerPollErrors` (> 5 failed polls in 10m) and
`ActivityFeedIndexerStalled` (no successful poll for 5 minutes, pages).
`getActivityFeedMetrics()` returns the same values as JSON.
