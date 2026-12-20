---
title: TypeScript SDK
description: Build the TypeScript client for Node.js or Bun, write with a producer, read with a consumer, tail a stream, and handle failed appends.
sidebar:
  order: 4
---

This guide covers the TypeScript client: building it, writing, reading, resuming, live feeds and
what its errors mean. It's pure TypeScript with no native addon and no runtime dependency, and
it speaks the same wire as the [Rust](/guides/rust) and [Go](/guides/go) clients, so the rules on
those pages (dedup ids, writer names, batches) apply here too.

## Install

The package is `@aperiodic-io/leader0-client`, and it is **not on npm yet**: build it from the
repository at the release tag, then install it from that folder.

```sh
git clone --branch v0.9.0 https://github.com/aperiodic-io/leader0
cd leader0/clients/typescript
npm ci && npm run build
cd /path/to/your/project
npm install /path/to/leader0/clients/typescript
```

It's an ES module and needs Node.js 22.18 or later, or Bun. Both are tested in CI; Deno isn't.

## Connect

```ts
import {
  Client,
  Start,
  RefusedError,
  TimeoutError,
} from '@aperiodic-io/leader0-client';

const nodes = ['tcp://node-0:7000', 'tcp://node-1:7000', 'tcp://node-2:7000'];
const client = Client.connect(nodes, 'YOUR-TOKEN');
```

List every node: the client fails over between them. It dials nothing until the first request.
Call `client.close()` when you're done.

Numbers that are u64 on the wire (epochs, sequence numbers, times) are `bigint`s when you read
them. Where an argument takes one, a safe-integer `number` works too. Payloads, keys and dedup ids
are `Uint8Array`s, or strings, which are sent as UTF-8.

## Write: producer

A producer writes one writer log of one stream. Name the writer after the process that owns it
(`collector-a`), and give each event a time in microseconds, a dedup id and a payload:

```ts
const producer = client.producer('nasdaq.aapl.trades', 'collector-a');
for (const trade of trades) {
  producer.send(trade.timeUs, trade.id, trade.raw);
  if (producer.isFull()) await producer.flush(); // sends a batch, doesn't wait for its ack
}
await producer.flush(); // sends what's left
await producer.sync(); // waits until every batch is durable on 2 nodes
```

- `send` only buffers. Nothing leaves the process until `flush`.
- `flush` sends what's buffered as a batch and returns without waiting for its ack, unless 128
  batches (8 MiB) are already in flight.
- **`sync` waits for the batches already flushed, so call `flush` first.**
- `isFull()` says the buffer reached a batch's limit (4,096 events or 1 MiB), and `inFlight` is
  how many batches are waiting for an ack.
- An empty dedup id means "never deduplicate".

Outcomes come back oldest first, through `flush` and `sync`. See
[Handling failed appends](/guides/append-failures).

## Read: consumer

A consumer reads one stream for a consumer group and commits its position:

```ts
const consumer = await client.consumer(
  'nasdaq.aapl.trades',
  'archiver',
  Start.committed(Start.beginning()),
);
for (;;) {
  const events = await consumer.poll(); // about 1 MiB of batches
  if (events.length === 0) {
    await new Promise((resolve) => setTimeout(resolve, 5)); // caught up
    continue;
  }
  for (const event of events) store(event.payload, event.timeUs);
  await consumer.commit(); // after you've made what you read durable
}
```

`poll` returns right away, empty when you're caught up. Events come in sequence order per writer.
Each `Event` has `stream`, `writer`, `epoch`, `seq`, `timeUs`, `key` (the dedup id, or a compacted
stream's key) and `payload`.

| `Start`               | Starts at                                           |
| --------------------- | --------------------------------------------------- |
| `Start.beginning()`   | The oldest event still kept                         |
| `Start.end()`         | Only events written from now on                     |
| `Start.atTime(ms)`    | The first batch logged at or after this time, in ms |
| `Start.committed(or)` | The group's last commit, or `or` if it has none     |

### Resume from a cursor you saved

A `Cursor` is a position valid on every node. `JSON.stringify` turns it into text with the numbers
as strings; to load it back, rebuild the entries:

```ts
import { Cursor } from '@aperiodic-io/leader0-client';

const saved = JSON.stringify(consumer.cursor);
// ... later, maybe in another process ...
const entries = (JSON.parse(saved) as [string, string, string][]).map(
  ([writer, epoch, seq]) => ({
    writer,
    epoch: BigInt(epoch),
    seq: BigInt(seq),
  }),
);
const resumed = client.consumerAt('nasdaq.aapl.trades', new Cursor(entries));
```

A `consumerAt` has no group, so it can't `commit`. A commit never moves a group back; to replay
on purpose, rewind the group (stream first, then group; no cursor is the start):

```ts
await client.rewind('nasdaq.aapl.trades', 'archiver');
```

`await client.position(stream, group)` returns a group's committed cursor, or `null`.

### Live feeds

`client.tail(stream, cursor)` is a live feed of one stream, pushed as it's stored. `next(timeoutMs)`
throws `TimeoutError` when nothing came in time and the tail is still open. Any other error ends
it: open another from `tail.cursor`, and you get the rest.

```ts
const tail = await client.tail('nasdaq.aapl.trades', consumer.cursor);
try {
  for (;;) {
    try {
      for (const event of await tail.next(1000)) handle(event);
    } catch (e) {
      if (!(e instanceof TimeoutError)) throw e;
    }
  }
} finally {
  tail.close();
}
```

`client.follow(streams)` is a live feed of many streams with no position: opened again, it starts
from now, and any error ends it. Its `next` gives `{ events }` or, when you add or remove streams
with `change(add, remove)`, `{ changed }`.

## Compacted streams, listing and deleting

On a stream marked `compacted` in the nodes' config, `put` writes a value under a key and `latest`
returns the newest value of every key. See [Compacted streams](/concepts/compacted).

```ts
const state = client.producer('risk.limits', 'risk-engine');
state.put(nowUs, 'AAPL', '{"max_qty":5}');
await state.flush();
await state.sync();
for (const { key, value } of await client.latest('risk.limits')) {
  console.log(new TextDecoder().decode(key), new TextDecoder().decode(value));
}
```

`await client.streams("nasdaq.")` lists the streams with that prefix that hold something.
`await client.delete(stream)` removes a stream from every node for good and returns the epoch it's
deleted below; if its answer is lost it throws `OutcomeUnknownError`, and
`await client.deletedBelow(stream)` tells you later whether it took effect.

## Owned streams

An owned stream has one writer at a time, with dense sequence numbers. `own` fences the previous
owner, whose next append throws `RefusedError`:

```ts
const owner = await client.own('orders.desk-1');
try {
  const firstSeq = await owner.append([{ timeUs: nowUs, payload: 'order-1' }]);
  await owner.told(); // best effort, 0.5 s at most: readers on every node see it
} catch (e) {
  if (e instanceof RefusedError)
    console.log('stop writing:', e.reason); // "fenced" or "deleted"
  else throw e;
}
```

Any other error from an append leaves its outcome unknown, and the owner takes no more appends:
call `own` again, then check `owner.len` or `await owner.read(from)`. Readers use a normal
consumer; the events come from the writer `__owner`. Once a node has promised a stream to an
owner, it refuses every plain producer of that stream until the stream is deleted. More in the
[Rust guide](/guides/rust).

## Errors

Every error is a `Leader0Error` with a `code`. The ones you'll handle:

| Error                                           | Means                                                             |
| ----------------------------------------------- | ----------------------------------------------------------------- |
| `RefusedError` (`reason`)                       | Nothing of the batch is stored                                    |
| `OutcomeUnknownError`                           | It may be stored; the producer doesn't send it again              |
| `StillInFlightError`                            | The oldest batch is unsettled at its deadline; call `sync` again  |
| `NotSentError`                                  | No node could be dialled: the request did nothing                 |
| `TimeoutError`, `TransportError`, `ClosedError` | A request timed out, a connection failed, or the client is closed |

What to do about each failed append is on [Handling failed appends](/guides/append-failures). In
TypeScript a refused or unknown batch is told once, with every batch after it that was in flight:
they lie past a gap in the epoch, and none is sent again. The producer goes on in a new epoch,
numbering from 0, and the events you sent and hadn't flushed go there. Send the events of the
failed batches again if you still may.

## TLS and timeouts

A node that serves TLS is `tls://host:port`. Its certificate is checked against the system's CAs,
or against `ca` (PEM) if you give one, for the address's host (or `serverName`):

```ts
import { readFileSync } from 'node:fs';

const client = Client.connect(
  ['tls://node-0:7000', 'tls://node-1:7000'],
  'YOUR-TOKEN',
  {
    ca: readFileSync('ca.pem'),
    rpcTimeoutMs: 2000, // how long a request waits for its node's answer (default 1500)
    appendDeadlineMs: 10_000, // how long an append is tried before its outcome is unknown (default 30000)
  },
);
```

Clients are identified by their token, not by a certificate. See [Security](/operate/security).

## Limits

- No consumer dedup window: a consumer delivers what the log holds. If two collectors write the
  same trades, the nodes drop the copies at ingest, but a copy that got in during a failover is
  delivered twice. Make what reads it idempotent on the dedup id (`event.key`). The Rust and Go
  consumers skip them for you. See [Deduplication](/concepts/dedup).
- A producer doesn't join flushes into larger batches while acks are out.
- A writer name is one producer at a time. Give each process its own.
- Client and nodes are tested together at one commit. Upgrade nodes before clients. See
  [Upgrades](/operate/upgrades).
