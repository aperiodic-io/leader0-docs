---
title: Go SDK
description: Install the Go client, write with a Producer, read with a Consumer, Tail or Follow, and set TLS and timeouts.
sidebar:
  order: 2
---

This guide covers the Go client: installing it, writing, the three ways to read, TLS, timeouts
and shutting down.

## Install

```sh
go get github.com/aperiodic-io/leader0/clients/go@v0.9.0
```

You need Go 1.25 or later; the module's `go.mod` names the `go1.26.11` toolchain, which its CI
builds with. Releases of the module are tags named `clients/go/vX.Y.Z`, so the version after `@`
is the one you pin. The Go client is `leader0-client`, as every SDK is: its module path is the
one above and its package is `leader0`.

```go
import leader0 "github.com/aperiodic-io/leader0/clients/go"
```

## Connect

```go
nodes := []string{"tcp://node-0:7000", "tcp://node-1:7000", "tcp://node-2:7000"}
cl, err := leader0.Connect(nodes, "YOUR-TOKEN")
if err != nil {
	log.Fatal(err)
}
defer cl.Close()
```

`Connect` only checks the addresses; it dials nothing until the first request. List every node:
the client fails over between them.

## Write: Producer

A producer writes one writer log of one stream. Give it a writer name that's unique to the
process (`collector-a`), and give each event a time in microseconds, a dedup id and a payload:

```go
p := cl.Producer("nasdaq.msft.trades", "collector-a")
for _, t := range trades {
	p.Send(t.TimeUs, []byte(t.ID), t.Raw)
	if p.IsFull() {
		if err := p.Flush(ctx); err != nil {
			log.Print(err)
		}
	}
}
if err := p.Sync(ctx); err != nil { // waits until every batch is durable on 2 nodes
	log.Print(err)
}
```

- `Send` buffers. `Flush` sends the buffer as a batch and returns without waiting for its ack,
  unless 128 batches (8 MiB) are already in flight.
- `Sync` flushes and waits for every ack.
- `IsFull` says the buffer hit a batch's limit (4,096 events or 1 MiB). `InFlight` counts
  batches waiting for an ack.
- An empty dedup id means "never deduplicate".

Calling `Flush` after every `Send` is fine. While a batch is unanswered, the next flushes join one
batch, so a burst goes out as a few large batches with no linger timer. What `Flush` and `Sync`
can fail with is in [Handling failed appends](/guides/append-failures).

For a compacted stream, use `p.Put(timeUs, key, value)` and read the newest value of every key
with `cl.Latest(ctx, stream)`, which returns `[]leader0.Entry` (`Key`, `Value`). See
[Compacted streams](/concepts/compacted).

## Read: Consumer

```go
c, err := cl.Consumer(ctx, "nasdaq.msft.trades", "archiver", leader0.Committed(leader0.Beginning()))
if err != nil {
	log.Fatal(err)
}
for {
	events, err := c.Poll(ctx, 1<<20) // about 1 MiB of batches
	if err != nil {
		log.Print(err) // often transient, e.g. waiting for a node that is restarting
		time.Sleep(100 * time.Millisecond)
		continue
	}
	if len(events) == 0 {
		time.Sleep(5 * time.Millisecond) // caught up
		continue
	}
	for _, e := range events {
		store(e.Stream, e.Writer, e.Seq, e.EventTimeUs, e.Payload)
	}
	if err := c.Commit(ctx); err != nil { // after what you read is durable
		log.Print(err)
	}
}
```

Start positions: `leader0.Beginning()`, `leader0.End()`, `leader0.AtTime(ms)` (ms since the epoch)
and `leader0.Committed(or)`. To resume from a position you stored yourself, take `c.Cursor()`
(a `leader0.Cursor`, valid on every node) and later open `cl.ConsumerAt(stream, cursor)`. A
`ConsumerAt` has no group, so it can't `Commit`.

A commit never moves a group back. To replay on purpose, rewind the group to a cursor (empty for
the start); note the order, stream first:

```go
err := cl.Rewind(ctx, "nasdaq.msft.trades", "archiver", leader0.Cursor{})
```

A consumer of that group opened before the rewind has its commits ignored until it's opened
again.

Where the nodes keep a dedup window, a `Consumer` delivers each dedup id once within it, and
`DuplicatesSkipped()` counts the copies it dropped. See [Deduplication](/concepts/dedup).
A `Consumer` is not safe for concurrent use: one goroutine per consumer.

## Which read

| You want                                                                                | Use                                         | How it behaves                                                                                       |
| --------------------------------------------------------------------------------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Every event of one stream once, at your own pace, with group commits and a dedup window | `cl.Consumer`, then `Poll`                  | Answers at once, with nothing when caught up                                                         |
| Every event of one stream once, pushed as it's stored, from a position                  | `cl.Tail(ctx, stream, cursor)`, then `Next` | Waits on the node. Keeps a `Cursor`: reopen from it on any node and you get the rest, nothing missed |
| Live events of many streams as they're stored                                           | `cl.Follow(ctx, streams)`, then `Next`      | Waits on the node. Has no position: reopened, it starts from now                                     |

### Tail

```go
tail, err := cl.Tail(ctx, "nasdaq.msft.trades", leader0.Cursor{}) // empty cursor: from the start
if err != nil {
	log.Fatal(err)
}
defer tail.Close()
for {
	events, err := tail.Next(ctx)
	if err != nil {
		// The tail ended (its node went away). Reopen from tail.Cursor().
		break
	}
	for _, e := range events {
		handle(e)
	}
}
```

### Follow

```go
f, err := cl.Follow(ctx, []string{"nasdaq.aapl.trades", "nasdaq.msft.trades"})
if err != nil {
	log.Fatal(err)
}
defer f.Close()
for {
	events, changed, err := f.Next(ctx)
	if err != nil {
		break // the feed ended: reopen with f.Members()
	}
	if changed != nil {
		continue // the node confirmed streams added or removed
	}
	for _, e := range events {
		handle(e)
	}
}
```

The first `Next` calls return a `*leader0.Changed` confirming each stream was added; events
follow. `f.Change(add, remove)` changes the set on the fly. Each stream is fed from its own
preferred node, so many subscribers spread over the cluster. Events of one stream arrive in
order; across streams, in no particular order.

A `Follow` ends when any of its nodes goes, including a restart. It can miss what was written
while it was closed, and after reopening it can repeat an event (tell repeats apart by
`Stream`, `Writer`, `Epoch`, `Seq`). If you can't miss anything, use `Tail` or a `Consumer`.

## List and delete streams

```go
names, err := cl.Streams(ctx, "nasdaq.") // the streams with that prefix that hold something
below, err := cl.Delete(ctx, "nasdaq.msft.trades")
```

`Delete` removes the stream from every node, for good, and returns the epoch it's deleted below. If
its answer is lost it fails with `ErrOutcomeUnknown`, and `cl.DeletedBelow(ctx, stream)` tells you
later whether it took effect: above what it was before, it did.

## Owned streams

An owned stream has one writer at a time, with dense sequence numbers. `Own` fences the previous
owner, whose next `Append` fails with a `*leader0.Refused`:

```go
o, err := cl.Own(ctx, "orders.desk-1")
if err != nil {
	log.Fatal(err)
}
seq, err := o.Append(ctx, []leader0.OwnedEvent{{TimeUs: nowUs(), Payload: []byte("order-1")}})
var refused *leader0.Refused
switch {
case errors.As(err, &refused):
	log.Printf("stop writing: %v", err) // Kind is leader0.RefusedFenced or RefusedDeleted
case err != nil:
	log.Printf("outcome unknown: call Own again and check Len(): %v", err)
default:
	log.Printf("stored at %d", seq)
}
```

Once a node has promised a stream to an owner it refuses every plain producer of that stream, with
`ErrRefused`, until the stream is deleted (more in the [Rust guide](/guides/rust)). Readers use a
normal `Consumer`; the events come from the writer `__owner`. `o.Told(ctx)` waits,
best effort and 0.5 s at most, until readers on every node see the last append. An `Owner` is not
safe for concurrent use. More in the [Rust guide](/guides/rust).

## TLS

A node that serves TLS is `tls://host:port`. By default its certificate is checked against the
system's CAs and the address's host name. To use your own CA, set `cl.TLS` before the first
request:

```go
ca, err := os.ReadFile("ca.pem")
if err != nil {
	return nil, err
}
roots := x509.NewCertPool()
roots.AppendCertsFromPEM(ca)

cl, err := leader0.Connect([]string{"tls://node-0:7000", "tls://node-1:7000", "tls://node-2:7000"}, "YOUR-TOKEN")
if err != nil {
	return nil, err
}
cl.TLS = &tls.Config{RootCAs: roots}
```

Clients are identified by their token, not by a certificate. See
[Security](/operate/security).

## Timeouts

Fields on the `Client`. Set them before the first request:

| Field            | Default | What                                                                                                                                                  |
| ---------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RPCTimeout`     | 1.5 s   | How long a request waits for its node's answer                                                                                                        |
| `AppendDeadline` | 30 s    | How long an append is tried on the nodes in turn before its outcome is unknown. The oldest batch is then sent again in its place (`ErrStillInFlight`) |
| `AppendWindow`   | 8       | How many frames of appends a node may have unanswered. 0 sends each append alone                                                                      |

```go
cl.RPCTimeout = 2 * time.Second
cl.AppendDeadline = 10 * time.Second
```

A `ctx` bounds how long a call waits, not the append itself. An append in flight keeps being
tried until it settles or you `Close` the client.

## Close

`cl.Close()` ends the client. Requests in flight fail, an append still being retried ends with
its outcome unknown, and any request after it fails with `leader0.ErrClosed`. A `Tail` and a
`Follow` have their own connections: close each with its own `Close`.

Before you close, `Sync` your producers so you know every batch's outcome.

## Go and Rust differ

| What                          | Go                                             | Rust                                                 |
| ----------------------------- | ---------------------------------------------- | ---------------------------------------------------- |
| List, page and delete streams | `Streams`, `Delete`, `DeletedBelow`; no paging | `streams`, `streams_page`, `delete`, `deleted_below` |
| A stream's end as a cursor    | No call; `leader0.End()` as a start            | `client.end(stream)`                                 |
| Pushed feeds                  | `Tail`, `Follow`                               | Only behind the crate's `wire` feature               |
| Learn of acks without waiting | `Reap`, `Oldest`, `Reaped`                     | No: `flush` and `sync`                               |
| Large events sent as chunks   | No                                             | `set_chunked`, up to 256 MiB                         |
| A slow node during an append  | Waits for `RPCTimeout`, then moves on          | Also sends the same bytes to the next node           |
| TLS without your own CA       | The system's CAs                               | Not possible: `trust_ca` first                       |

## Limits

- One process per writer name. A newer producer of the same writer fences the older one.
- `Follow` has no position and `Tail` no dedup window. Only a `Consumer` gives you both resume
  and once-per-id delivery.
- Client and nodes are tested together at one commit. Upgrade nodes before clients. See
  [Upgrades](/operate/upgrades).
