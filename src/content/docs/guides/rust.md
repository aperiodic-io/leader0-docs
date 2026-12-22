---
title: Rust SDK
description: Add leader0-client to a Rust project, write events with a producer, read them with a consumer, and resume from anywhere.
sidebar:
  order: 1
---

This guide walks through the Rust SDK, `leader0-client`: adding it, writing, reading, resuming,
compacted streams and the calls you'll reach for most.

## Add the dependency

```sh
cargo add leader0-client@0.9
cargo add tokio --features full
```

Or point at a local checkout with `path = "../leader0/clients/rust"`. The crate needs Rust 1.90
or later and runs on Tokio.

## Connect

```rust
use leader0_client::{Client, Start};

let nodes = ["tcp://node-0:7000", "tcp://node-1:7000", "tcp://node-2:7000"];
let client = Client::connect(&nodes, "YOUR-TOKEN")?;
```

List every node. The client fails over between them on its own, and a `Client` is cheap to
clone, so hand a copy to each task.

## Write: producer

A producer writes one writer log of one stream. Name the writer after the process that owns it
(`collector-a`), and give each event a time in microseconds, a dedup id and a payload:

```rust
let mut producer = client.producer("nasdaq.aapl.trades", "collector-a");
for trade in trades {
    producer.send(trade.time_us, trade.id.as_bytes(), &trade.raw);
    if producer.is_full() {
        producer.flush().await?; // sends a batch, doesn't wait for its ack
    }
}
producer.sync().await?; // flushes the rest and waits until every batch is acked
```

- `send` only buffers. Nothing leaves the process until `flush` or `sync`.
- `flush` sends what's buffered and returns without waiting for the ack, unless 128 batches
  (8 MiB) are already in flight. It also reports failures of older batches.
- `sync` waits until every batch sent so far is durable on 2 nodes.
- `is_full` says the buffer reached a batch's limit (4,096 events or 1 MiB).
- `in_flight()` is how many batches are waiting for an ack.

It's fine to call `flush` after every event: while a batch is unanswered, the next flushes join
one batch, so you get large batches under load without a linger timer. An empty dedup id means
"never deduplicate". See [Handling failed appends](/guides/append-failures) for what `flush`
and `sync` can fail with.

## Read: consumer

A consumer reads one stream for a consumer group and commits its position:

```rust
let start = Start::Committed { or: Box::new(Start::Beginning) };
let mut consumer = client.consumer("nasdaq.aapl.trades", "archiver", start).await?;
loop {
    let events = consumer.poll(1 << 20).await?; // about 1 MiB of batches
    if events.is_empty() {
        tokio::time::sleep(std::time::Duration::from_millis(5)).await; // caught up
        continue;
    }
    for event in &events {
        store(&event.payload, event.event_time_us)?;
    }
    consumer.commit().await?; // after you've made what you read durable
}
```

`poll` returns right away, empty when you're caught up. Events come in sequence order per writer.
Each `Event` has `stream`, `writer`, `epoch`, `seq`, `event_time_us` and `payload`. If a node is
down, `poll` moves to another.

Where the nodes keep a dedup window, the consumer delivers each dedup id once within it, even if
the log holds two copies. After restarting from a commit it may first return an error saying it
waits for a node that holds everything it read; that's transient, so poll again. More in
[Deduplication](/concepts/dedup).

### Where to start

| `Start`                   | Starts at                                                           |
| ------------------------- | ------------------------------------------------------------------- |
| `Start::Beginning`        | The oldest event still kept                                         |
| `Start::End`              | Only events written from now on                                     |
| `Start::Time(ms)`         | The first batch logged at or after this time, in ms since the epoch |
| `Start::Committed { or }` | The group's last commit, or `or` if it has none                     |

```rust
let hour_ago = leader0_client::now_ms() - 3_600_000;
let replay = client.consumer("nasdaq.aapl.trades", "replay", Start::Time(hour_ago)).await?;
```

### Resume from a cursor you saved

Commits live in the cluster. If you'd rather keep the position next to your own data (say, in the
same transaction as an upload), take the consumer's `Cursor` and save it. A cursor is a map from
`LogId` to a sequence number and is valid on every node. One way to store it, with `serde_json`:

```rust
use leader0_client::{Cursor, LogId};

fn save_cursor(cursor: &Cursor) -> Vec<u8> {
    let entries: Vec<(&LogId, &u64)> = cursor.iter().collect();
    serde_json::to_vec(&entries).expect("a cursor serializes")
}

fn load_cursor(bytes: &[u8]) -> Cursor {
    let entries: Vec<(LogId, u64)> = serde_json::from_slice(bytes).expect("a saved cursor");
    entries.into_iter().collect()
}

let saved = save_cursor(consumer.cursor());
// ... later, maybe in another process ...
let mut consumer = client.consumer_at("nasdaq.aapl.trades", load_cursor(&saved));
```

A `consumer_at` has no group, so its `commit` fails. To store a cursor you kept as a group's
position, use `client.commit(group, stream, &cursor)`.

A commit never moves a group back: commit an older cursor and the group stays where it was. To
replay on purpose, rewind the group:

```rust
// Back to the start (an empty cursor), or to any cursor you saved.
client.rewind("archiver", "nasdaq.aapl.trades", &Cursor::new()).await?;
```

A consumer of that group opened before the rewind keeps committing, and the group ignores those
commits until the consumer is opened again.

## Compacted streams: latest value per key

Mark the stream as compacted in every node's config:

```json
{ "streams": { "risk.limits": { "compacted": true } } }
```

Then `put` writes a value under a key and `latest` returns the newest value of every key:

```rust
let mut state = client.producer("risk.limits", "risk-engine");
state.put(now_us(), b"AAPL", br#"{"max_qty":5}"#);
state.put(now_us(), b"MSFT", br#"{"max_qty":50}"#);
state.sync().await?;

for (key, value) in client.latest("risk.limits").await? {
    println!("{} = {}", String::from_utf8_lossy(&key), String::from_utf8_lossy(&value));
}
```

On a stream that isn't compacted, `latest` returns nothing. See
[Compacted streams](/concepts/compacted).

## List and delete streams

```rust
for name in client.streams("nasdaq.").await? {
    println!("{name}");
}
let below = client.delete("nasdaq.msft.trades").await?;
```

`streams(prefix)` lists the streams with that prefix that hold something, in name order. It's
not a snapshot: a stream created or deleted meanwhile may or may not be in it. For many streams,
page with `streams_page(prefix, after, limit)`, which returns a page of names and whether there
are more (pass the last name as `after`).

`delete` removes every writer log of the stream on every node, for good, and returns the epoch
it's deleted below. A producer created after the delete writes a fresh stream of the same name;
one created before has its next batch refused (`append_refused`). If a delete's answer gets
lost, `client.deleted_below(stream)` tells you whether it took effect: above what it was before,
it did. Go has `Streams`, `Delete` and `DeletedBelow`, but no paging.

## Owned streams

An owned stream has exactly one writer at a time, with dense sequence numbers across owners.
Taking ownership fences the previous owner, which is stopped at its next append. Owned streams
are part of the open-source build:

```rust
let mut owner = client.own("orders.desk-1").await?;
let first_seq = owner.append(&[(now_us(), b"order-1".as_slice())]).await?;
owner.told().await; // optional, best effort (0.5 s at most): readers on every node see it
```

- `append` returns the sequence number of its first event, once a majority of the stream's
  nodes hold it.
- If `e.refused()` is `Some`, a newer owner took over or the stream was deleted. Nothing was
  stored; stop writing.
- Any other error leaves the outcome unknown, and the owner takes no more appends
  (`is_poisoned()`). Call `client.own` again, then check `owner.len()` (the next sequence number)
  or `owner.read(from, max_bytes)` to see what landed.
- `own` claims at the clock. A node that refuses the claim because it is fenced at or above that
  epoch (an owner whose clock ran ahead) is claimed past once, at the clock or one above its
  fence, whichever is greater: the later claim takes the stream over, as any takeover does. A
  second refusal is the answer. Two owners that claim at about the same moment can fence each
  other once each, so an application that calls `client.own` again on every refusal takes turns
  with the other: call it again on `e.reclaim()` only. Every SDK with owners does this.
- Readers use a normal consumer. An owned stream's events come from the writer `__owner`.
- `owner.current()` asks whether this owner still holds the stream, without fencing anyone.
  `client.delete_owned(stream, owner.epoch())` deletes it, unless a newer owner took over.

An owned stream is closed to plain writers. Once a node has promised the stream to an owner, it
refuses any other producer's batch for that stream (a bare `append_refused`, with no reason on the
wire), even after a claim that later failed, until the stream is deleted and created again. A
stream that already holds a plain writer's data can't be claimed: pick a new name, or delete it
first. Two cases still get through: repair copies batches a node missed, so an append that was
acknowledged before the promise still reaches every node, and an exact retry of a batch a node
already holds is answered as a duplicate, so a producer whose ack was lost isn't told "nothing
stored". When a stream's nodes change, a node follows every peer once more before the change settles, and
takes an owned stream's copies from a majority of the nodes of each list it went by.

One open-source node serves owned streams with the same fencing. Failover to another node is in
the [Enterprise edition](/editions).

## TLS

For nodes that serve TLS, use `tls://` addresses and trust your CA once per process, before
connecting:

```rust
leader0_client::trust_ca(std::path::Path::new("ca.pem"))?;
let client = Client::connect(&["tls://node-0:7000", "tls://node-1:7000"], "YOUR-TOKEN")?;
```

The node's certificate is checked against that CA and the address's host name. The Rust client
doesn't fall back to the system's CAs: without `trust_ca`, a `tls://` connection fails. The CA
is one per process; calling `trust_ca` again replaces it. Clients are identified by their token,
not by a certificate. See [Security](/operate/security).

## Timeouts

| Call                                            | Default | What                                                                   |
| ----------------------------------------------- | ------- | ---------------------------------------------------------------------- |
| `Client::connect_with_timeout(nodes, token, d)` | 1.5 s   | How long a request waits for a node's answer, plus 1 s per 4 MB sent   |
| `client.set_append_deadline(d)`                 | 30 s    | How long an append is tried on the nodes before its outcome is unknown |
| `client.set_append_window(n)`                   | 8       | How many frames of appends a node may have unanswered                  |

Set the last two on a fresh client, before you clone it or use it; they fail on a shared one.

## You want to → use

| You want to                               | Use                                                              |
| ----------------------------------------- | ---------------------------------------------------------------- |
| Write events                              | `client.producer(stream, writer)`, then `send`, `flush`, `sync`  |
| Read and resume after restarts            | `client.consumer(stream, group, start)`, then `poll`, `commit`   |
| Start somewhere else                      | `Start::Beginning`, `Start::End`, `Start::Time(ms)`              |
| Read from a cursor you saved              | `client.consumer_at(stream, cursor)`                             |
| Store a cursor as a group's position      | `client.commit(group, stream, &cursor)`                          |
| Know where a stream ends now              | `client.end(stream)`, merged from 2 of 3 nodes                   |
| Replay a group from an older cursor       | `client.rewind(group, stream, &cursor)`                          |
| Keep the newest value per key             | `producer.put(time, key, value)`, `client.latest(stream)`        |
| List or delete streams                    | `client.streams(prefix)`, `client.delete(stream)`                |
| One fenced writer per stream              | `client.own(stream)`, then `append`                              |
| Send large events as chunks (256 MiB max) | `set_chunked(true)` on every producer and consumer of the stream |
| Trade bytes for client CPU                | `producer.set_batch_codec(BatchCodec::Lz4)` (zstd by default)    |
| Check dedup at the reader                 | `consumer.duplicates_skipped()`, `dedup_overflowed()`            |

Errors are `leader0_client::Error`. Print them with `{:#}` to see every cause.

## Limits

- No pushed live feed in the default API: poll, and sleep briefly when a poll comes back empty.
  (`Client::tail` exists behind the crate's `wire` feature and returns low-level types.)
- A writer name is one producer at a time: once a node stores a batch from a newer producer of
  that writer, it takes nothing more from the older one. Give each process its own writer name.
- Client and nodes are tested together at one commit. Upgrade nodes before clients. See
  [Upgrades](/operate/upgrades).
