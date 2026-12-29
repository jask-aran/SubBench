# Faults found during the Go port (2026-12-29)

The Go client gives the same output as the Python client, faults included. Correct each
fault in both clients in one change. `tests/test_go_client.py` then shows that they agree.

The figures below come from one collector's readings from 2026-11-24 to 2026-12-29.

| # | Fault | Effect | Where |
|---|---|---|---|
| 1 | Spend has a local date. A window has UTC dates. Where local time is ahead of UTC, spend after local midnight can fall outside its own window. | Eleven five-hour windows that reset from 18:00 to 24:00 UTC show $0.00 of spend. The hourly records show $157. | `store.py`, `window_start_date` and `window_end_date` |
| 2 | A Claude reading from 0 to 1 is multiplied by 100. The endpoint reports percent, so 1% becomes 100%. | No 1% reading was ever stored for the five-hour or weekly meter. At least 79 readings of 100% were 1%. | `entitlement.py`, `_normalise_claude` |
| 3 | Model shares are divided by the total of every window with the same reset time. | In 8 weekly windows of Claude the shares add to 50%. | `push.py`, `totals` in `build_reports` |
| 4 | `subbench data reset` keeps `priced_points`, `window_estimates`, `usage_hourly` and `reports`. | The estimator still uses every old reading after "Every observation deleted". | `cli.py`, `_data` |
| 5 | A redirect to another host is followed with the login attached. | A provider that redirects would pass the token on. The Go client refuses. | `net.py`, `request` |

Faults 1 and 2 change published figures. With both corrected, confirmed windows go from 33
to 42, and Claude Pro gets its first settled weekly figure in this period ($297.86).

| Settled figure | Now | 1 corrected | 2 corrected | Both |
|---|---|---|---|---|
| ChatGPT Plus, five-hour | $8.40 | $8.65 | $8.40 | $8.65 |
| ChatGPT Plus, weekly | $79.82 | $79.82 | $79.82 | $79.82 |
| Claude Pro, five-hour | $42.07 | $42.07 | $43.64 | $43.64 |
| Claude Pro, weekly | none | $297.86 | none | $297.86 |
| Claude Max 5X, five-hour | $395.39 | $395.39 | $395.39 | $395.39 |

For fault 1 the test used the local date of each window boundary. For fault 2 it changed a
stored 100% to 1% where the meter was at 0-1% before it, or at 0-5% after it in the same window.
