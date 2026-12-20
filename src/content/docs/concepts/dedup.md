---
title: Deduplication
description: How leader0 drops duplicate events, how to turn it on, and which cases are exact and which are best effort.
sidebar:
  order: 3
---

This page explains the three layers of duplicate handling in leader0, how to switch on the one
that's off by default, and where duplicates can still get through.

:::caution[Dedup by id is off by default]
Nodes don't drop events by dedup id until you set `dedup_window_ms` in every node's config. Until
then, two collectors sending the same trade id store it twice, and a consumer delivers it twice.
Retries of the same batch are still stored once.
:::

## Three layers

| Layer                  | What it catches                                                       | On by default?                         |
| ---------------------- | --------------------------------------------------------------------- | -------------------------------------- |
| Batch identity         | The SDK retrying the same batch on another node                       | Yes, always                            |
| Write-path dedup by id | Two producers sending events with the same dedup id within the window | No: set `dedup_window_ms`              |
| Consumer window        | Copies of an id that got past the write path, at the reader           | Follows the stream's `dedup_window_ms` |

## Retries are always idempotent

Every batch has an identity: `(stream, writer, epoch, first sequence)`. When an append times out,
the SDK sends the very same bytes to the next node. A node that already holds that batch answers
`Duplicate` and stores nothing new. So "at least once" from the producer becomes "stored once",
with no setting at all.

This only covers one producer retrying its own batch. Two collectors are two writers, so their
batches have different identities. That's what dedup ids are for.

## Turning on dedup by id

Give each event a dedup id that names it at the source, such as the exchange trade id:

```rust
// collector-a and collector-b both run this against the same feed
let mut producer = client.producer("nasdaq.aapl.trades", "collector-a");
producer.send(trade.ts_us, trade.id.as_bytes(), &trade.raw);
```

```go
p := cl.Producer("nasdaq.aapl.trades", "collector-b")
p.Send(trade.TsUs, []byte(trade.ID), trade.Raw)
```

Then add a window to **every** node config and restart the nodes:

```json
{ "dedup_window_ms": 300000 }
```

Five minutes (300,000 ms) is a sensible start for raw market data: long enough to cover a
collector reconnecting and replaying. A node then drops an event whose dedup id it saw on the same
stream within the window, in a batch that it accepted and has seen acknowledged (or earlier in the
same batch). Events with an empty dedup id are never dropped.

| Key                       | Default                                                               | What                                                                                                                                        |
| ------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `dedup_window_ms`         | unset (off)                                                           | How long a node remembers an id.                                                                                                            |
| `dedup_max_entries`       | 8,000,000                                                             | Most ids kept per stream (about 28 bytes each on the node that accepts the stream). Past it, the window shortens instead of memory growing. |
| `dedup_max_total_entries` | 32,000,000, fewer if an eighth of the cgroup memory limit holds fewer | Most ids across all streams.                                                                                                                |

With a window set, both SDKs send a stream's appends to the same node, so producers of one stream
normally meet the same dedup index. The node that accepts a batch decides what's a duplicate; the other nodes copy
its decision.

## The consumer window

Write-path dedup is per node and best effort, so the log can sometimes hold an id twice (see
below). The Rust and Go `Consumer` cover that: each keeps the ids it delivered within the stream's
window and skips a later copy. It does this across node moves, and after a restart from its
committed cursor it first reads back the window it had passed so it can still recognize copies.

The window follows when a node accepted each batch, not your event time or the consumer's
clock. It costs the consumer about 45 bytes per id, up to `DEDUP_MAX_ENTRIES` (Go:
`DedupMaxEntries`), 1,000,000 by default, or the nodes' `dedup_max_entries` if lower:

```rust
let mut consumer = client.consumer("nasdaq.aapl.trades", "vwap", start).await?;
consumer.set_dedup_max_entries(200_000); // before the first poll
// ...
println!("skipped {} copies", consumer.duplicates_skipped());
```

| Rust                      | Go                      | Tells you                                                        |
| ------------------------- | ----------------------- | ---------------------------------------------------------------- |
| `duplicates_skipped()`    | `DuplicatesSkipped()`   | Copies of an already-delivered id it skipped                     |
| `dedup_overflowed()`      | `DedupOverflowed()`     | Ids let go early at the cap; a later copy of one gets through    |
| `dedup_rebuild_stopped()` | `DedupRebuildStopped()` | Its read-back after a restart stopped before covering the window |

The consumer keeps a window only when the nodes report one. With `dedup_window_ms` unset, it
keeps none.

## What's best effort

Write-path dedup can let a second copy into the log when:

- **A failover sends the two copies to different nodes.** Each node checks its own index, so
  copies accepted by two different nodes within moments can both be stored.
- **The first copy's batch isn't acknowledged yet.** A node drops an event only against a batch
  it has seen acknowledged, so that losing the batch it dropped against can't lose the event. A
  copy that reaches the node before the first copy's batch is acknowledged is stored too.
- **A node restarts inside the window.** On a cluster, a restart rebuilds the window from the log
  as ids that drop nothing: a copy that arrives after the restart is stored. A node on its own,
  with no peers, rebuilds ids that go on dropping.

In both cases the Rust and Go `Consumer` still deliver the id once. Readers with no state of
their own (a `Tail`, a `Follow`, the CLI `read`) see both copies.

## What it does not do

- **Not past the window.** An id seen again after `dedup_window_ms` is a new event.
- **Not on compacted streams.** A compacted stream's key is its compaction key, and those streams
  are never deduplicated.
- **Not past a commit.** A consumer that restarts redelivers what it read after its last commit,
  as with any at-least-once reader. Commit after you've made what you read durable.
- **Not every id forever on overflow.** At `dedup_max_entries`, the oldest quarter of ids go and
  the window gets shorter for that stream.
- **No hash-only standby.** An earlier design had a standby collector send only hashes of its
  events. That was removed; nodes refuse such appends. Both collectors send full events.

For a full A/B setup, see [A/B feed handlers](/guides/redundant-collectors).
