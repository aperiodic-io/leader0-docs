---
title: Python SDK
description: Install leader0-client for Python, write with a producer, read with a consumer, tail a stream, and handle failed appends. Asyncio and blocking.
sidebar:
  order: 3
---

This guide covers the Python client: installing it, writing, reading, resuming, owned streams and
what its errors mean. It's pure Python with no native extension, and it's asyncio first, with a
blocking client of the same shape. It speaks the same wire as the [Rust](/guides/rust) and
[Go](/guides/go) clients, so the rules on those pages (dedup ids, writer names, batches) apply
here too.

## Install

```sh
pip install "leader0-client[zstd]"
```

The package is `leader0-client` and you import it as `leader0_client`. It needs Python 3.10 or
later. The `zstd` extra adds the [`zstandard`](https://pypi.org/project/zstandard/) package, which
you need before Python 3.14 to read zstd batches (every Rust and Go producer writes them by
default). Without it, reading one raises `Unsupported`, and your producers write uncompressed
batches.

## Connect

```python
import asyncio

from leader0_client import Client, Start


async def main() -> None:
    nodes = ["tcp://node-0:7000", "tcp://node-1:7000", "tcp://node-2:7000"]
    async with Client(nodes, "YOUR-TOKEN") as client:
        ...


asyncio.run(main())
```

List every node: the client fails over between them. It dials nothing until the first request.
A `Client` belongs to one event loop.

## Write: producer

A producer writes one writer log of one stream. Name the writer after the process that owns it
(`collector-a`), and give each event a time in microseconds, a dedup id and a payload:

```python
producer = client.producer("nasdaq.aapl.trades", "collector-a")
for trade in trades:
    producer.send(trade.time_us, trade.id.encode(), trade.raw)
    if producer.full:
        await producer.flush()  # sends a batch, doesn't wait for its ack
await producer.flush()  # sends what's left
await producer.sync()  # waits until every batch is durable on 2 nodes
```

- `send` only buffers. Nothing leaves the process until `flush`.
- `flush` sends what's buffered as a batch and returns without waiting for its ack, unless 128
  batches (8 MiB) are already in flight.
- **`sync` does not send what's buffered.** It waits for the batches already flushed, so call
  `flush` first.
- `full` says the buffer reached a batch's limit (4,096 events or 1 MiB), and `in_flight` is how
  many batches are waiting for an ack. Both are properties, not calls.
- An empty dedup id means "never deduplicate".

Outcomes come back oldest first, through `flush` and `sync`. See
[Handling failed appends](/guides/append-failures).

## Read: consumer

A consumer reads one stream for a consumer group and commits its position:

```python
consumer = await client.consumer("nasdaq.aapl.trades", "archiver", Start.COMMITTED_OR_BEGINNING)
while True:
    events = await consumer.poll(1 << 20)  # about 1 MiB of batches
    if not events:
        await asyncio.sleep(0.005)  # caught up
        continue
    for event in events:
        store(event.payload, event.time_us)
    await consumer.commit()  # after you've made what you read durable
```

`poll` returns right away, empty when you're caught up. Events come in sequence order per writer.
Each `Event` has `stream`, `writer`, `epoch`, `seq`, `time_us`, `key` (the dedup id, or a
compacted stream's key) and `payload`.

| `Start`                         | Starts at                                                |
| ------------------------------- | -------------------------------------------------------- |
| `Start.BEGINNING`               | The oldest event still kept                              |
| `Start.END`                     | Only events written from now on                          |
| `Start.TIME` with `time_ms=...` | The first batch logged at or after this time, in ms      |
| `Start.COMMITTED_OR_BEGINNING`  | The group's last commit, or the beginning if it has none |
| `Start.COMMITTED_OR_END`        | The group's last commit, or the end if it has none       |

```python
replay = await client.consumer("nasdaq.aapl.trades", "replay", Start.TIME, time_ms=hour_ago_ms)
```

### Resume from a cursor you saved

A `Cursor` is a position valid on every node. It iterates as `(writer, epoch, seq)` tuples, so it
is easy to store next to your own data:

```python
import json

from leader0_client import Cursor


def save_cursor(cursor: Cursor) -> str:
    return json.dumps(list(cursor))


def load_cursor(text: str) -> Cursor:
    return Cursor((w, e, s) for w, e, s in json.loads(text))


saved = save_cursor(consumer.cursor)
# ... later, maybe in another process ...
consumer = client.consumer_at("nasdaq.aapl.trades", load_cursor(saved))
```

A `consumer_at` has no group, so it can't `commit`. A commit never moves a group back; to replay
on purpose, rewind the group (stream first, then group; `None` is the start):

```python
await client.rewind("nasdaq.aapl.trades", "archiver", None)
```

`await client.position(stream, group)` returns a group's committed cursor, or `None`.

### Live feeds

`tail` is a live feed of one stream from a cursor, pushed as it's stored. On any
error it ends: open another from `tail.cursor`, and you get the rest.

```python
async with await client.tail("nasdaq.aapl.trades", consumer.cursor) as tail:
    async for events in tail:
        for event in events:
            handle(event)
```

`await client.follow(streams)` is a live feed of many streams with no position: opened again, it
starts from now, and any error ends it. Its `next(timeout)` gives a batch of one stream's events,
a `Changed` confirming streams you added or removed with `change`, or `None` when nothing came
within the timeout.

## Compacted streams, listing and deleting

On a stream marked `compacted` in the nodes' config, `put` writes a value under a key and `latest`
returns the newest value of every key as `(key, value)` pairs. See
[Compacted streams](/concepts/compacted).

```python
state = client.producer("risk.limits", "risk-engine")
state.put(now_us(), b"AAPL", b'{"max_qty":5}')
await state.flush()
await state.sync()
for key, value in await client.latest("risk.limits"):
    print(key.decode(), value.decode())
```

`await client.streams("nasdaq.")` lists the streams with that prefix that hold something.
`await client.delete(stream)` removes a stream from every node for good and returns the epoch it's
deleted below; if its answer is lost it raises `OutcomeUnknown`, and `await
client.deleted_below(stream)` tells you later whether it took effect.

## Owned streams

An owned stream has one writer at a time, with dense sequence numbers. `own` fences the previous
owner, whose next append raises `OwnerRefused`:

```python
from leader0_client import OwnedEvent, OwnerRefused

owner = await client.own("orders.desk-1")
try:
    first_seq = await owner.append([OwnedEvent(now_us(), b"order-1")])
    await owner.told()  # best effort, 0.5 s at most: readers on every node see it
except OwnerRefused as e:
    print("stop writing:", e.reason)  # "fenced" or "deleted"
```

Any other error from an append leaves its outcome unknown, and the owner takes no more appends:
call `own` again, then check `owner.len` or `await owner.read(from_seq)`. Readers use a normal
consumer; the events come from the writer `__owner`. Once a node has promised a stream to an
owner, it refuses every plain producer of that stream until the stream is deleted. More in the
[Rust guide](/guides/rust).

## Errors

Every error is a `Leader0Error`. The ones you'll handle:

| Error                                 | Means                                                             |
| ------------------------------------- | ----------------------------------------------------------------- |
| `Refused` (`reason`)                  | Nothing of the batch is stored                                    |
| `OutcomeUnknown`                      | It may be stored; the producer doesn't send it again              |
| `StillInFlight`                       | The oldest batch is unsettled at its deadline; call `sync` again  |
| `NotSent`                             | No node could be dialled: the request did nothing                 |
| `OwnerRefused` (`reason`, `epoch`)    | A newer owner took over, or the stream was deleted                |
| `Timeout`, `TransportError`, `Closed` | A request timed out, a connection failed, or the client is closed |

What to do about each failed append is on [Handling failed appends](/guides/append-failures). In
Python a refused or unknown batch is told once, with every batch after it that was in flight: they
lie past a gap in the epoch, and none is sent again. The producer goes on in a new epoch,
numbering from 0, and the events you sent and hadn't flushed go there. Send the events of the
failed batches again if you still may. Epochs are taken under a lock, so producers opened at once
on several threads never share one.

## TLS and timeouts

A node that serves TLS is `tls://host:port`. Its certificate is checked against the system's CAs,
or against `ca_file` or `ssl_context`, for the address's host (or `server_name`):

```python
client = Client(
    ["tls://node-0:7000", "tls://node-1:7000"],
    "YOUR-TOKEN",
    ca_file="ca.pem",
    rpc_timeout=2.0,  # seconds a request waits for its node's answer (default 1.5)
    append_deadline=10.0,  # seconds an append is tried before its outcome is unknown (default 30)
)
```

Clients are identified by their token, not by a certificate. See [Security](/operate/security).

## Blocking client

`leader0_client.sync.Client` has the same calls without `await`. It runs its own event loop, so
give each thread its own client:

```python
from leader0_client import sync

with sync.Client(nodes, "YOUR-TOKEN") as client:
    producer = client.producer("orders", "checkout-service")
    producer.send(now_us(), b"order-1001", payload)
    producer.flush()
    producer.sync()
```

## Limits

- No consumer dedup window: a consumer delivers what the log holds. If two collectors write the
  same trades, the nodes drop the copies at ingest, but a copy that got in during a failover is
  delivered twice. Make what reads it idempotent on the dedup id (`event.key`). The Rust and Go
  consumers skip them for you. See [Deduplication](/concepts/dedup).
- A producer doesn't join flushes into larger batches while acks are out, and writes zstd (when
  available) or uncompressed batches only; it reads LZ4 ones.
- A writer name is one producer at a time. Give each process its own.
- Client and nodes are tested together at one commit. Upgrade nodes before clients. See
  [Upgrades](/operate/upgrades).
