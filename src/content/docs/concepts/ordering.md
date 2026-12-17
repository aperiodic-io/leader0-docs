---
title: Ordering
description: What order leader0 guarantees (per writer, exactly) and what it doesn't (one order across producers).
sidebar:
  order: 5
---

This page says precisely which order you can rely on in leader0, which you can't, and what that
means if you run two feed handlers on the same feed.

## The short version

- **Per writer: exact.** Every reader sees each writer log's events in the order the writer
  numbered them, with no gaps and no reordering.
- **Across writers: no single order.** There's no sequencer assigning one global offset. Two
  collectors' events can interleave differently on different reads.
- **Event time is yours.** leader0 never rewrites it, and offers an event-time sorted read as
  a snapshot, not as a live guarantee.

## Per-writer order

A writer log `(stream, writer, epoch)` has one producer, which numbers its events 0, 1, 2, … The
nodes don't pick an order; they keep the writer's. A `Consumer`, a `Tail` and a cursor all deliver
a writer's events in sequence order.

A writer log is also gap-free. If batch 41 of `collector-a` hasn't reached the node you're reading
from but batch 42 has, the cursor stops at 41 for that writer and waits. (Batches can arrive at a
node in any order; it can't tell "never sent" from "not here yet".) Repair fills the gap (it runs
every second by default). A log held at a gap for longer than `gap_held_ms` (default 5 minutes) shows
up in the `leader0_logs_held_at_gap` metric.

The SDK producers never leave a gap on purpose: a batch whose outcome is unknown is sent again
byte for byte, and after a refused batch the producer starts a new epoch from sequence 0.

## Across writers

When a stream has several writers, a `Consumer` or `Tail` gives you each writer in order, but how
writers interleave is the order the node you read from stored them. Another node, or the same
node after repair, may interleave them differently.

There's also an **event-time read**: sorted by `(event_time, writer, epoch, seq)`, so every node
holding the same events returns the same order. The CLI's `read` uses it:

```sh
./target/release/leader0-node read --cluster cluster/cluster.json --stream market --limit 10
```

It's a snapshot of what one node holds, good for inspection and replays of settled data. It scans
the whole stream, so it isn't a substitute for a consumer.

If you need events of several writers in event-time order, sort them yourself, after a delay you
choose. leader0 doesn't tell you when event time X is "complete" (there are no watermarks yet), so
a late event, one whose event time is older than what you've already seen, is always possible.

## What this means for A/B feeds

Say `collector-a` and `collector-b` both publish the AAPL trade feed into one stream,
with trade ids as dedup ids. With [dedup on](/concepts/dedup), each trade is stored once:
whichever collector's copy got there first. So the stream is a mix of the two writers, and:

- Within each collector's events, order is exact.
- Across them, it isn't. If A is 2 ms behind B for a moment, you can get trade 1001 from B, then
  trade 1000 from A.

In our A/B [benchmark](https://github.com/aperiodic-io/market-message-broker-benchmarks), about
6% of deliveries arrived out of order across the two publishers. That's expected: leader0
doesn't promise cross-publisher order.

What to do about it:

- **Order by the exchange's own sequence or timestamp** in your consumer, if your downstream
  needs strict order. Most feeds carry one.
- **Use one stream per collector** if you want each feed handler's view intact, and merge
  downstream.
- **Check completeness, not just order.** Book builders care that every update arrived. With A/B
  dedup, a message one collector missed is usually there from the other.

## What it does not do

- No total order across producers in one stream. If you need that, you need a sequencer: a
  consensus-ordered log like Kafka or Redpanda, or Aeron Cluster.
- No linearizable reads. A read from one node covers what that node holds; after repair all nodes
  agree.
- No watermarks or "event time complete" signal.
- No reordering by event time on the live path. A consumer won't hold back an event to wait for an
  earlier one from another writer.
