# Faults corrected on 2026-12-29

These faults were found during the Go port. Each one is corrected.

| # | Fault | Effect on this collector's history | Correction |
|---|---|---|---|
| 1 | Spend has a local date, but a window had UTC dates. | Where local time is ahead of UTC, spend after local midnight could fall outside its own window. Eleven five-hour windows showed $0.00. | Window bounds use local dates. |
| 2 | A Claude reading from 0 to 1 was multiplied by 100. The endpoint reports whole percents. | 353 readings of 1% were stored as 100%. | The value is stored as it is. |
| 3 | Model shares were divided by the total of every window with the same reset time. A scoped window also listed models outside its scope. | In 8 weekly windows the shares added to 50%. | Shares are per window, and a scoped window lists its own model family only. |
| 4 | `subbench data reset` kept prices, estimates, hourly usage and reports. | The estimator still used the deleted readings. | Every table is emptied. |
| 5 | A redirect to another site was followed with the login attached. | None known. | Only a redirect within the same site is followed. |
| 6 | A reading could use only a report confirmed before it. When an unchanged report was confirmed again, readings before that moment lost it and used an older report. | 6,532 of 57,924 readings used an older report, and 2,969 of them were then too old to use. The price also depended on when it was calculated. | A report first seen before a reading and confirmed after it prices that reading. |
| 7 | The model weight fit stopped after almost no steps. | None: no fit has enough evidence yet. | Convergence is measured in quota percent. |
| 8 | An hour's totals were replaced when an agent deleted part of its old logs. | Hourly totals for November are too low. No estimate uses them. | An hour never loses requests. |

Stored prices have a version (`priced_points.pricing`). The first refresh after this change
prices every reading again, one time. A reading whose report was pruned keeps its price.

The original value of the 353 readings was not kept, so it was inferred. A run of 100% is
false if the meter was at 0% or 1% before it, or the window had just started, and the meter
was below 100% after it in the same window. All 291 other readings of 100% follow a reading
of 85% or more. No reading was unclear.

## Spend at a stand-in price

A new model has no published price for its first hours, so its spend was recorded at a
stand-in price. For Claude Fable 5.2 (2026-11-09 to 2026-11-10) and Claude Opus 5.6
(2026-12-21 to 2026-12-23) that price was about twice the real one. The 882 reports of that
time were priced again from their own token counts. The result is exact for Opus 5.6 and
within 0.4% for Fable 5.2.

The collector does not do this by itself yet. After the next model launch, the readings of
the first day can again have the wrong spend.

## Known approximation

The conversion from a five-hour limit to a weekly limit uses one ratio per account. On this
data the ratio differs by about 5% between Claude Pro and Claude Max 5X.
