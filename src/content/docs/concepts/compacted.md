---
title: Compacted streams
description: Streams that keep the newest value of every key, for reference data, state and checkpoints.
sidebar:
  order: 6
---

This page shows how to keep "the latest value per key" in leader0, the way you'd use a compacted
Kafka topic: instrument reference data, the last book snapshot per symbol, or an archiver's
checkpoints.

## How it works

A compacted stream is an ordinary stream with one extra rule: for every key, the nodes keep the
newest value, through retention and restarts. You write with `put` (time, key, value) and read
every key's newest value with `latest`.

"Newest" means last by event time, with ties broken by `(writer, epoch, seq)`, not last to
arrive. Replication and repair bring batches to each node in its own order, and this way every
node picks the same value.

## Turn it on

Name the stream in the `streams` section of every node's config:

```json
{
  "streams": {
    "ref.instruments": { "compacted": true }
  }
}
```

The node refuses a class (a name ending in `*`) that's compacted: each compacted stream has to be
named on its own.

## Write and read

```rust
let mut producer = client.producer("ref.instruments", "refdata-loader");
producer.put(now_us(), b"AAPL", br#"{"tick":"0.01","lot":"1"}"#);
producer.put(now_us(), b"MSFT", br#"{"tick":"0.01","lot":"1"}"#);
producer.sync().await?;

for (key, value) in client.latest("ref.instruments").await? {
    println!("{} = {}", String::from_utf8_lossy(&key), String::from_utf8_lossy(&value));
}
```

```go
p := cl.Producer("ref.instruments", "refdata-loader")
p.Put(nowUs, []byte("AAPL"), spec)
err = p.Sync(ctx)

entries, err := cl.Latest(ctx, "ref.instruments") // []leader0.Entry{Key, Value}
```

`latest` asks enough of the stream's nodes to be sure it sees every acknowledged put, and merges
their answers by the same newest-wins rule.

A compacted stream is still a stream: a `Consumer` or `Tail` reads its puts as events, in order
per writer.

## Limits

| Limit                        | Default           | What happens                                                                                                                                                                                |
| ---------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `compacted_stream_bytes_max` | 64 MiB per stream | A put that would grow the stream's keys and values past it is refused, before anything is stored. Puts that replace a key with a value no larger, retries and replication still go through. |

- **The map lives in RAM.** Each compacted stream's keys and newest values are held in memory,
  and written out whole as a snapshot each retention pass. At the 64 MiB default, plan for about
  140 MiB per stream at its peak.
- **No classes.** Compacted streams must be named one by one in the config, so they suit a few
  reference or state streams, not one stream per symbol.
- **No dedup.** The key is the compaction key; compacted streams are never deduplicated by id.
- **No chunking.** A value must fit in a batch; large-event chunking doesn't apply to `put`.
- **Old values are gone.** Like any compacted log, only the newest value per key is guaranteed to
  survive retention.
- **A write with an older event time loses.** If a put carries an event time older than the
  key's current value, it doesn't replace it. Use a clock that moves forward, or the source's
  version timestamp.
- **Moving a stream.** When an operator changes the node list and a compacted stream moves, it
  takes the values its retained batches hold. Values that only survived in the old node's snapshot
  (their batches already gone by retention) don't move with it.
