---
title: 'Reading: consumers, cursors and tails'
description: The ways to read a stream, what a cursor is, and why it works on every node.
sidebar:
  order: 4
---

This page covers the ways to read from leader0 and when to use each: a `Consumer` for every
event once with commits, a `Tail` for a live push from a position, `Follow` for a live view of
many streams, and `latest` for compacted streams.

## Cursors

A cursor is a reader's position: for each writer log in the stream, the next sequence number to
read.

```text
{ (collector-a, epoch 1765…): 18422, (collector-b, epoch 1765…): 18419 }
```

Since writers number their own events, this means the same thing on every node. Save a cursor
from node 0, hand it to node 2, and you continue at the same place: nothing skipped, nothing
twice. That's what makes failover on the read side boring.

## Which read to use

| You want                                                                    | Use                                                                  | Behavior                                                 |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------- |
| Every event once, at your own pace, with group commits and the dedup window | `Consumer`: `poll`, `commit`                                         | Answers at once; an empty result means caught up         |
| Every event of one stream, pushed as it's stored, resumable                 | `Tail` (Go: `cl.Tail`; Rust: `client.tail` with the `wire` feature)  | Waits on the node; keeps a cursor                        |
| Live events of many streams, no position                                    | `Follow` (Go; Rust: `client.subscribe_many` with the `wire` feature) | Pushed; starts from "now" each time it opens             |
| The newest value of each key                                                | `latest`                                                             | One answer, for [compacted streams](/concepts/compacted) |

## Consumers and groups

A consumer reads a stream for a named group. `commit` stores the group's position on the cluster,
so the next consumer of that group, on any machine and through any node, picks up there.

```rust
use leader0_client::Start;

let start = Start::Committed { or: Box::new(Start::Beginning) };
let mut consumer = client.consumer("nasdaq.aapl.trades", "archiver", start).await?;
loop {
    let events = consumer.poll(1 << 20).await?; // about 1 MiB of batches
    if events.is_empty() {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        continue;
    }
    write_to_parquet(&events)?;  // make it durable on your side first
    consumer.commit().await?;    // then move the group's position
}
```

```go
c, err := cl.Consumer(ctx, "nasdaq.aapl.trades", "archiver", leader0.Committed(leader0.Beginning()))
events, err := c.Poll(ctx, 1<<20)
err = c.Commit(ctx)
```

Each event carries its stream, writer, epoch, sequence, event time (µs) and payload. A `poll`
fails over to the stream's next node on an error. The consumer also runs the
[dedup window](/concepts/dedup) when the stream has one.

### Where to start

| Rust                      | Go                      | Starts at                                                         |
| ------------------------- | ----------------------- | ----------------------------------------------------------------- |
| `Start::Beginning`        | `leader0.Beginning()`   | The start of the stream                                           |
| `Start::End`              | `leader0.End()`         | The current end: only new events                                  |
| `Start::Time(ms)`         | `leader0.AtTime(ms)`    | The first batch stored at or after this time (ms since the epoch) |
| `Start::Committed { or }` | `leader0.Committed(or)` | The group's last commit, or `or` if it has none                   |

`Time` goes by when batches were stored, not by your events' event time.

### Keeping your own cursor

An archiver that checkpoints its position next to its output doesn't need a group. Read the
consumer's position with `cursor()` (Go: `Cursor()`), store it with your data, and resume with
`client.consumer_at(stream, cursor)` (Go: `cl.ConsumerAt(stream, cursor)`). A consumer made this
way has no group, so `commit` returns an error.

## Tail: live from a cursor

A tail is a push feed of one stream from a cursor: everything after it, then each new batch as
it's stored. It keeps its own position, so when its connection or node goes away you open it
again from `Cursor()` on any node and get the rest.

```go
t, err := cl.Tail(ctx, "nasdaq.aapl.trades", c.Cursor())
if err != nil {
    return err
}
for {
    events, err := t.Next(ctx)
    if err != nil {
        // resume from where it ended, on any node
        if t, err = cl.Tail(ctx, "nasdaq.aapl.trades", t.Cursor()); err != nil {
            return err
        }
        continue
    }
    updateBook(events)
}
```

Pass an empty cursor (`leader0.Cursor{}`) to start from the beginning of the stream. In Rust,
`client.tail(stream, &cursor)` gives the same feed but returns the low-level wire client's
batches; it needs `features = ["wire"]`.

## Follow: many streams, no position

`cl.Follow(ctx, streams)` (Go) is one live feed of any number of streams, say every symbol's
book on a venue. Each stream comes from its preferred node; events of one stream arrive in order,
across streams in no particular order. Add or drop streams with `Change`.

A `Follow` has no position. When it ends (a node it reads from restarts, for example), you open it
again with `Members()` and it starts from "now": events written in between are missed, and an
event can arrive twice. Tell those apart by `(Stream, Writer, Epoch, Seq)`. Use it for dashboards
and live views. For anything that must not miss an event, use a `Tail` or a `Consumer`. In Rust,
`client.subscribe_many(&streams)` gives the same feed as the low-level wire client's batches, with
`features = ["wire"]`.

## Latest values

On a compacted stream, `client.latest(stream)` (Go: `cl.Latest(ctx, stream)`) returns the newest
value of every key in one call. See [Compacted streams](/concepts/compacted).

## What it does not do

- **No total order across writers.** A `poll` gives each writer's events in sequence order; how
  writers interleave depends on the node. See [Ordering](/concepts/ordering).
- **A cursor stops at a gap.** If a writer's batch 41 hasn't arrived on the node yet, the cursor
  waits there for that writer even if batch 42 has. Repair fills it in.
- **Reads can lag a node behind.** A node serves what it holds. One that's still repairing after
  a restart answers with what it has so far: late, but never out of order per writer.
- **Commits aren't consensus values.** A group's position is stored on the cluster's nodes and
  copied between them, not agreed through a leader.
- **A group is a saved position, not a work queue.** There are no partitions to hand out, so two
  consumers in one group both read every event. Run one consumer per group per stream.
- **A tail doesn't say when it has caught up.** If you need to know, ask for the stream's end
  (`client.end(stream)` in Rust) and compare.
- **`Follow` and the multi-stream feed aren't resumable.** By design.
