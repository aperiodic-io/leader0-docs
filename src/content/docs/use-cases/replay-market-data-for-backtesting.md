---
title: Replay market data for backtesting
description: Replay captured ticks from leader0 into a backtest, starting at a time or a cursor, pacing by event time, merging streams and reading history from S3.
---

leader0 keeps captured market data as streams you can read again from any point. A backtest opens a
consumer at a start time or a saved cursor, on any node, and gets each writer's events in their
exact order, each with the event time your feed handler set (normally the exchange's). History older than the nodes' disks is
served from the object store for tiered streams, so replaying last quarter needs no restore. The
same consumer code reads live data and history. For research across months and symbols, query the
Parquet export with a SQL engine instead.

## Where a replay starts

| Rust                         | Go                      | Starts at                                                    |
| ---------------------------- | ----------------------- | ------------------------------------------------------------ |
| `Start::Beginning`           | `leader0.Beginning()`   | The oldest event still kept                                  |
| `Start::Time(ms)`            | `leader0.AtTime(ms)`    | The first batch stored at or after this time                 |
| `Start::Committed { or }`    | `leader0.Committed(or)` | The group's last commit, or `or` if it has none              |
| `client.consumer_at(s, cur)` | `cl.ConsumerAt(s, cur)` | A cursor you saved, for example next to a backtest's results |

`Time` goes by when batches were stored, not by your events' event time. For captured live data the
two are close; for data you loaded later in bulk they aren't, so start from the beginning or a saved
cursor instead. See [Reading](/concepts/reading).

## A replay in Rust

Give each backtest run its own group, so runs don't move each other's positions:

```rust
use leader0_client::Start;

// 2026-12-15 00:00 UTC, in milliseconds since the epoch
let start = Start::Time(1_797_292_800_000);
let mut consumer = client
    .consumer("binance/trades.btcusdt", "backtest-run-42", start)
    .await?;
loop {
    let events = consumer.poll(1 << 20).await?;
    if events.is_empty() {
        break; // caught up with what's stored
    }
    for event in &events {
        strategy.on_trade(event.event_time_us, &event.payload);
    }
}
```

An empty `poll` means the consumer has caught up. Keep polling instead of breaking, and the same
loop carries on into live data.

## Pacing and order

A consumer answers as fast as you poll, so a replay runs as fast as your strategy does. To replay at
the recorded speed, sleep in your loop by the gap between consecutive `event_time_us` values.

Order is exact per writer. Across writers (two feed handlers on one stream) and across streams, the
interleaving depends on the node you read from, so a replay that feeds several symbols or channels
into one strategy should merge them by the exchange's timestamp or sequence. leader0 has no
watermarks yet, so a late event is always possible near the live edge; for settled data that doesn't
matter. The CLI's event-time read returns the same order on every node that holds the same events,
which is handy for checking a replay. See [Ordering](/concepts/ordering).

## Event time and accept time

Every event carries the event time the feed handler gave it, normally the exchange's timestamp in
microseconds. The Parquet export (Delta Lake or Iceberg) adds the time the cluster accepted each batch
(`accept_ms`) beside `event_time_us`. The first says when the exchange stamped an event, the second
when it reached your cluster, which matters when a backtest must not act on data before it arrived.

## History in the object store

A stream class with `tier: true` keeps recent data on the nodes' disks and older data in S3 or a
mounted filesystem. A read from further back than a node holds is served from the store by any
node, byte for byte, so the replay code doesn't change. See
[Tiered streams and the object store](/operate/retention#tiered-streams-and-the-object-store).

For a sweep across many days and symbols, the export's Delta Lake or Iceberg table fits better:
DuckDB, Spark, Trino and DataFusion read it directly, partitioned by stream and day.

## FAQ

### Can I replay market data from a specific time?

Yes, with `Start::Time` (Go: `leader0.AtTime`), which starts at the first batch stored at or after
that time. For an exact point, save the consumer's cursor and resume from it.

### Is a replay deterministic?

Each writer's events come in the same order every time. How writers and streams interleave can
differ between nodes, so merge by event time or the exchange's sequence if your strategy needs one
order across them.

### Can I replay data older than the nodes keep on disk?

Yes, if the stream's class is tiered: older batches are read from the object store through any node.
Streams that aren't tiered keep only what their retention leaves on disk; the off-site archive is
for restoring a cluster, not for reads.

### Does replaying slow down live consumers?

A replay is a reader like any other: it uses disk, network and CPU on the node that serves it. The
public benchmark tests this case, with one subscriber that joins 90 s late and reads from the
beginning next to 10 or 20 live ones; its charts are in the
[benchmark repository](https://github.com/aperiodic-io/market-message-broker-benchmarks#a-slow-and-a-late-subscriber).

## Sources

- leader0, [Reading](/concepts/reading), [Ordering](/concepts/ordering),
  [Retention and stream classes](/operate/retention), [Rust SDK](/guides/rust), and the
  [README](https://github.com/aperiodic-io/leader0) for the Parquet export to Delta Lake or Iceberg.
- [Market-data broker benchmark](https://github.com/aperiodic-io/market-message-broker-benchmarks).
