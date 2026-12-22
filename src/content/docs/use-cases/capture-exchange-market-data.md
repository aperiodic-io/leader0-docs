---
title: Capture and store exchange market data
description: Build a tick-capture pipeline with leader0, covering feed handlers, dedup ids, retention per channel, S3 tiering and Parquet, with config and Go code.
---

To capture exchange market data with leader0, run two feed handlers on the same feed and have each
append the venue's raw messages to one stream per channel and symbol, with the exchange's id as the
dedup id and the exchange's timestamp as the event time. leader0 acknowledges each batch once it
is fsynced (on two of three nodes in a cluster, which is in the [Enterprise edition](/editions)), and with dedup on it stores each message once, however
many handlers sent it. Live strategies tail the streams,
an archiver or the built-in Parquet export feeds research, and older data moves to S3 by stream
class. This page walks through each piece.

## The pipeline

```text
exchange ─┬─► feed handler A ─┐                              ┌─► strategy (Tail, from the end)
          └─► feed handler B ─┴─► binance/trades.btcusdt ────┼─► archiver (Consumer, own cursor)
                                  binance/book.btcusdt       └─► research (Parquet in S3)
```

## 1. Name streams so classes can match them

Retention, tiering and export can be set per stream class, and a class is a name prefix ending in `*`.
Put the venue and the channel first and the symbol last, and one line of config covers every symbol
of a channel:

| Stream                   | Holds                              |
| ------------------------ | ---------------------------------- |
| `binance/trades.btcusdt` | Trades for one symbol              |
| `binance/book.btcusdt`   | Order book diffs for one symbol    |
| `binance/bbo.btcusdt`    | Best bid and offer updates         |
| `refdata/instruments`    | Instrument definitions (compacted) |

Streams are cheap: there are no partitions to size, and a stream nobody writes to leaves RAM for a
summary on disk. See [Streams, writers and events](/concepts/streams).

## 2. Write raw messages with the exchange's id and time

Each feed handler process gets its own writer name. For each message, pass the exchange's timestamp
in microseconds, a dedup id from the exchange's message, and the payload as you received it, so you
can re-parse it later if your normaliser changes.

```go
cl, err := leader0.Connect(nodes, token)
if err != nil {
	log.Fatal(err)
}
book := cl.Producer("binance/book.btcusdt", "collector-a")
for msg := range updates { // your WebSocket or multicast reader
	book.Send(msg.ExchangeTimeUs, []byte(msg.UpdateID), msg.Raw)
	if err := book.Flush(ctx); err != nil {
		log.Print(err)
	}
}
```

Calling `Flush` after every `Send` is fine: while a batch is unanswered, the next flushes join one
batch, so a burst goes out as a few large batches with no linger timer. What a failed flush means and
what to do is in [Handling failed appends](/guides/append-failures). Good dedup ids per channel
(trade id, update id, a snapshot's last update id) are listed in
[Run A/B feed handlers without duplicates](/guides/redundant-collectors#2-pick-a-dedup-id).

## 3. Configure the nodes: dedup, retention, tiering

Dedup by id is off until you set a window. Then give each channel the time on disk it needs and keep
the rest in an object store:

```json
{
  "dedup_window_ms": 300000,
  "object_store": { "url": "s3://md-archive/leader0" },
  "streams": {
    "binance/book.*": {
      "retention_ms": 86400000,
      "tier": true,
      "remote_retention_ms": 7776000000
    },
    "binance/trades.*": { "retention_ms": 604800000, "tier": true },
    "refdata/instruments": { "compacted": true }
  }
}
```

Here the nodes keep a day of book diffs and a week of trades on disk. The store keeps book diffs for
90 days and trades for good, and any node serves a read from further back than its disk holds, byte
for byte. Set the same values on every node. The node checks the rules at startup: a `tier` class needs
`retention_ms` and `object_store` and can't have `retention_bytes` or be `compacted`, and with a
`tier` class the node itself can't have a `retention_ms`. See [Retention and stream classes](/operate/retention).

A node trims a tiered stream only once the store holds it, so size the disks for an outage of the
object store, and alert on `leader0_archive_lag_seconds`. Appends never wait for the store.

## 4. Read it live and for research

| Reader                   | Use                                                                                                     |
| ------------------------ | ------------------------------------------------------------------------------------------------------- |
| A strategy, live         | `Tail` from the current end, or `Follow` for many streams at once                                       |
| An archiver to your lake | A `Consumer` that saves its cursor next to its output                                                   |
| A backtest               | A `Consumer` from a start time; see [Replay market data](/use-cases/replay-market-data-for-backtesting) |
| Latest instrument data   | `latest` on the compacted stream                                                                        |

If you'd rather not run an archiver, the node can export chosen streams to a Delta Lake
or Iceberg table of Parquet files in your object store, partitioned by stream and day. Each row carries the event's
stream, writer, sequence, event time, accept time, dedup id and payload, and DuckDB, Spark, Trino
and DataFusion read the table without a leader0 decoder. Its configuration is in
[retention](/operate/retention#export-to-parquet-delta-and-iceberg).

## How much hardware

The public benchmark is close to this pipeline: the busiest 18 minutes of a Binance USDⓈ-M futures
day (50 symbols; trades, book tickers and depth updates), 38k msg/s on average with 84k msg/s peaks,
to two subscribers. A three-node leader0 cluster ([Enterprise edition](/editions)) on two cores per node delivered every message in
order at 9.75 ms p99, using 2.78 cores and 0.7 GiB of broker memory across the three nodes, with
fsync within 100 ms of the ack. One host, not dedicated machines: see the
[benchmark repository](https://github.com/aperiodic-io/market-message-broker-benchmarks#real-time-load)
for the setup. For your own sizing, see [Run a cluster](/operate/cluster#hardware).

## FAQ

### Should I store raw exchange messages or normalised ones?

Raw, at least for the record. A normaliser changes, and you can rebuild normalised data from raw
messages, but not always the other way round. leader0 stores payloads as bytes, so the format is yours.

### How long can leader0 keep tick data?

As long as the object store does. A `tier` class without `remote_retention_ms` stays in the store
for good and stays readable through any node.

### Can I query captured ticks with SQL?

Yes, through the Parquet export, as a Delta Lake or an Iceberg table: DuckDB (`delta_scan` or
`iceberg_scan`), Spark, Trino and DataFusion read the table directly. Or point your archiver's Parquet output at the same engines.

### What if one feed handler drops out?

The other keeps writing, and the stream has every message either one received. With dedup on, a
message both received is stored once. See
[Run A/B feed handlers without duplicates](/guides/redundant-collectors).

## Sources

- leader0, [README](https://github.com/aperiodic-io/leader0) (tiering and the Parquet export to Delta
  Lake or Iceberg), [Retention and stream classes](/operate/retention), [Reading](/concepts/reading)
  and [Go SDK](/guides/go).
- [Market-data broker benchmark](https://github.com/aperiodic-io/market-message-broker-benchmarks).
