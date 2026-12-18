---
title: Streams, writers and events
description: The data model. Streams hold events, each producer writes its own numbered log, and that's why leader0 needs no partitions.
sidebar:
  order: 1
---

This page covers the four things leader0 stores and moves around: streams, events, writer logs
and batches. Once you have these, the rest of the docs read easily.

## Streams

A stream is a named sequence of events, like `nasdaq.aapl.trades` or `cme.es.book`. You
don't create it up front: the first append creates it. One stream per symbol, venue or trading
session is normal, and idle streams leave RAM and wait on disk until someone uses them again.

A stream can have its own retention, or be [compacted](/concepts/compacted), through the
`streams` section of the node config. A key ending in `*` sets it for a whole class of streams
(`"nasdaq.*"`). See [Retention](/operate/retention).

### Deleting and listing streams

`client.delete(stream)` (Go: `cl.Delete(ctx, stream)`) deletes every writer log of a stream, on every node, for good. A
node that was down during the delete can't hand the stream back when it returns. The bytes leave
each node's disk within `delete_within_ms` (7 days by default). A producer that was writing the
stream before the delete is refused afterwards; a new producer starts the stream afresh.

`client.streams(prefix)` (Go: `cl.Streams(ctx, prefix)`) lists the names of the streams under a prefix that hold something,
through any node. From a shell:

```sh
./target/release/leader0-node streams --cluster cluster/cluster.json --prefix nasdaq.
```

## Owned streams

A stream normally has many writers, each with its own log. An **owned stream** has one writer at
a time instead, with dense sequence numbers across owners: a new owner takes over and fences the
old one. You take it with `client.own(stream)`; see the [Rust SDK guide](/guides/rust) and the
[Go SDK guide](/guides/go).

Once a node has promised a stream to an owner, it takes no batch from a plain producer on that
stream, from a client or as a peer's copy. The plain producer's append is refused (`Rejected`). That
holds on the nodes the promise reached, and it holds until the stream is deleted: even a claim
that later fails leaves the nodes it reached closed to plain writers. Repair isn't admission, so a
batch acknowledged before the promise still reaches a node that missed it. A retry of a batch the
node already holds still answers as a duplicate, so a producer whose ack was lost isn't told
nothing was stored. To use a name for plain writers again, delete the stream and start afresh.

## Events

An event has three parts that you supply:

| Field      | What it is                                                                                                                                                     |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Event time | A `u64` timestamp in microseconds. Your source picks it: the exchange timestamp, or when your collector received the message.                                  |
| Dedup id   | Bytes that name the event, such as the exchange's trade id. Empty means "never deduplicate". Up to 1 KiB is sent as is; a longer id is sent as a 16-byte hash. |
| Payload    | Your bytes. leader0 doesn't parse them.                                                                                                                        |

When you read an event back you also get where it came from: its stream, writer, epoch and
sequence number.

```rust
// (event time µs, dedup id, payload)
producer.send(exchange_ts_us, b"AAPL:4210977312", &trade_bytes);
```

```go
p.Send(exchangeTsUs, []byte("AAPL:4210977312"), tradeBytes)
```

## Writer logs

Every producer writes its own log. A writer log is named by three things:

```text
(stream, writer, epoch)
```

- **Writer** is a name you choose per producer, such as `collector-a` or `nasdaq-fh-ny4`.
- **Epoch** is picked by the SDK when you create a producer (from the clock, in nanoseconds). A
  producer that restarts gets a new epoch, so it starts a fresh log instead of guessing where the
  old one ended.
- **Sequence numbers** belong to the writer. The producer numbers its events 0, 1, 2, … within
  its epoch. No broker assigns offsets, so the nodes have nothing to agree on.

Because the writer owns the numbering, a retry is easy to spot: the same batch carries the same
`(stream, writer, epoch, first sequence)` and the same bytes, and a node that already has it
stores nothing new. See [Deduplication](/concepts/dedup).

A writer name is one producer at a time. Once a node holds a batch from a newer epoch of
`collector-a`, it refuses batches from older epochs of `collector-a`. So if you run two collectors
on the same feed, give them different writer names.

## Batches

Producers send events in batches: each `flush` sends what's buffered as one batch. The
producer's `is_full` (Go: `IsFull`) tells you to flush at 4,096 events or 1 MiB
(`MAX_BATCH_EVENTS` and `MAX_BATCH_BYTES` in Rust), whichever comes first. A batch is immutable:
once sent, a retry carries exactly the same bytes. The SDKs compress each batch with zstd by
default, and the nodes store and replicate it as sent.

You don't need a linger setting. While an append is waiting for its ack, the next `flush` joins a
held batch instead of going out alone, so a burst goes out as a few large batches rather than
thousands of tiny ones.

An event bigger than a batch needs chunking (`set_chunked` on the Rust producer and consumer).
See the [Rust SDK guide](/guides/rust).

## Why there are no partitions

In Kafka, a partition is the unit of order and of leadership: one broker leads it and assigns
its offsets. You size partition counts up front and rebalance when they're wrong.

In leader0 the unit of order is the writer log, and nobody leads it. Its order is the order
its writer numbered it. So:

- There's no partition count to choose. Ten collectors writing one stream are ten writer logs,
  each in exact order.
- There's no leader to elect when a node dies. The producer sends the same batch to another node.
- A reader's position is a list of "next sequence per writer log". That means the same thing
  on every node, so a [cursor works anywhere](/concepts/reading).

The price is that there's no single total order across writers. See
[Ordering](/concepts/ordering).

## Limits

- A stream is stored on 3 nodes by default, picked by a hash of its name. A single very hot
  stream is bounded by what those nodes can take; spread load over more streams, not more
  partitions. See [How a cluster works without a leader](/concepts/leaderless).
- A node refuses an append that would open more than `max_writer_logs_per_stream` writer logs
  (default 1,000,000) on one stream. A producer per short-lived process is fine; a new writer
  name per event isn't.
- Batches on the wire are capped at 8 MiB, and a batch must fit in a segment (`segment_size`,
  1 GiB by default).
