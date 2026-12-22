---
title: Run A/B feed handlers without duplicates
description: Two collectors on the same exchange feed, one stream, every trade stored and read once. Setup, full Go code, failover and window sizing.
sidebar:
  order: 6
---

Run two feed handlers on the same exchange feed, write both into one stream, and have every
trade read once. If one handler dies, the other has already written the same trades, and nothing
fails over because nothing was leading. This guide sets it up end to end.

## How it works

```text
exchange ──► collector-a ──┐                        ┌──► archiver (Consumer)
         └─► collector-b ──┴─► nasdaq.aapl.trades ──┤
                                                    └──► strategy (Consumer)
```

- Each collector is a producer with **its own writer name** (`collector-a`, `collector-b`).
  Two processes must never share a writer name.
- Both send each trade with the **same dedup id**: the exchange's trade id.
- The node that accepts the second copy sees an id of a batch it has already acknowledged within
  the window, and drops it. A copy that arrives before that ack is stored, and the `Consumer`
  skips it.
- If a copy slips past the write path anyway, the `Consumer` skips it.

## 1. Turn on dedup on every node

Dedup by id is **off by default**. Until you set a window, both copies are stored and a consumer
delivers both. Add this to every node's config:

```json
{ "dedup_window_ms": 300000 }
```

Restart the node. On a cluster (Enterprise), restart the nodes one at a time, waiting for each to
come back: with 2 of 3 up, appends are still acknowledged. Set the same value on every node: each node decides for the batches it
accepts, so a node without a window lets copies through.

## 2. Pick a dedup id

The id has to be the same on both handlers and come from the exchange's message, never from
anything local such as receive time or a counter.

| Feed                   | Good dedup id                                                |
| ---------------------- | ------------------------------------------------------------ |
| Trades                 | The exchange's trade id                                      |
| Order book diffs       | The exchange's update id or sequence number for that message |
| Book snapshots         | The snapshot's last update id                                |
| Anything without an id | Leave the id empty: it's never deduplicated                  |

Keep one instrument per stream (`nasdaq.aapl.trades`), or put the symbol in the id when a
stream holds several and ids only repeat per symbol. Ids up to 1 KiB are sent as they are; longer
ones are hashed.

## 3. The code

A complete Go program. The `main` function stands in for the exchange: handler A dies after
trade 1,200 and handler B connected late, missing the first 300. The archiver still gets all
2,000 trades, once each. With dedup on, it prints
`2000 distinct trades, 2000 delivered`.

```go
package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"strconv"
	"sync"
	"time"

	leader0 "github.com/aperiodic-io/leader0/clients/go"
)

const stream = "nasdaq.aapl.trades"

// Trade is one message from the exchange's trade stream.
type Trade struct {
	ID     uint64 // the exchange's trade id: the same on both feeds
	TimeUs uint64 // exchange time, microseconds
	Raw    []byte // the message as received
}

// collect appends one feed handler's trades. Run one per handler, each with its own writer name.
func collect(ctx context.Context, cl *leader0.Client, writer string, trades <-chan Trade) error {
	p := cl.Producer(stream, writer)
	for t := range trades {
		p.Send(t.TimeUs, strconv.AppendUint(nil, t.ID, 10), t.Raw)
		// Flush after every message: while a batch is unanswered, the next flushes join one
		// batch, so you get low latency when it's quiet and big batches when it's busy.
		if err := p.Flush(ctx); err != nil {
			report(writer, err)
		}
	}
	for {
		err := p.Sync(ctx)
		if !errors.Is(err, leader0.ErrStillInFlight) {
			report(writer, err)
			return err
		}
	}
}

func report(writer string, err error) {
	switch {
	case err == nil:
	case errors.Is(err, leader0.ErrStillInFlight):
		log.Printf("%s: no node answered in time, still retrying: %v", writer, err)
	default:
		// ErrRefused or ErrOutcomeUnknown: one batch of this writer may be missing.
		// The other collector carries the same trades, so log it and keep going.
		log.Printf("%s: batch failed: %v", writer, err)
	}
}

// archive reads every trade once, whichever collector wrote it, until ctx ends.
func archive(ctx context.Context, cl *leader0.Client, handle func(leader0.Event)) error {
	c, err := cl.Consumer(ctx, stream, "archiver", leader0.Committed(leader0.Beginning()))
	if err != nil {
		return err
	}
	defer func() { log.Printf("archiver: skipped %d copies", c.DuplicatesSkipped()) }()
	for ctx.Err() == nil {
		events, err := c.Poll(ctx, 1<<20)
		if err != nil {
			log.Printf("archiver: %v", err) // e.g. waiting for a node during a restart
			time.Sleep(100 * time.Millisecond)
			continue
		}
		if len(events) == 0 {
			time.Sleep(20 * time.Millisecond) // caught up
			continue
		}
		for _, e := range events {
			handle(e)
		}
		if err := c.Commit(ctx); err != nil {
			return err
		}
	}
	return nil
}

func main() {
	ctx := context.Background()
	nodes := []string{"tcp://127.0.0.1:7000", "tcp://127.0.0.1:7001", "tcp://127.0.0.1:7002"}
	cl, err := leader0.Connect(nodes, os.Getenv("LEADER0_TOKEN"))
	if err != nil {
		log.Fatal(err)
	}
	defer cl.Close()

	// A stand-in for the exchange: 2,000 trades sent to both handlers. Handler A dies after
	// trade 1,200; handler B connected late and missed the first 300.
	const n = 2000
	a, b := make(chan Trade, n), make(chan Trade, n)
	for i := range uint64(n) {
		id := 5_000_000 + i
		t := Trade{ID: id, TimeUs: uint64(time.Now().UnixMicro()), Raw: fmt.Appendf(nil, `{"t":%d,"p":"231.45","q":"100"}`, id)}
		if i < 1200 {
			a <- t
		}
		if i >= 300 {
			b <- t
		}
	}
	close(a)
	close(b)

	var wg sync.WaitGroup
	for writer, feed := range map[string]chan Trade{"collector-a": a, "collector-b": b} {
		wg.Add(1)
		go func() { defer wg.Done(); _ = collect(ctx, cl, writer, feed) }()
	}
	wg.Wait()

	actx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	seen := map[string]int{}
	if err := archive(actx, cl, func(e leader0.Event) { seen[string(e.Payload)]++ }); err != nil {
		log.Fatal(err)
	}
	total := 0
	for _, k := range seen {
		total += k
	}
	fmt.Printf("%d distinct trades, %d delivered\n", len(seen), total)
}
```

In production each collector is its own process, on its own host, with its own exchange
connection, and `collect` reads from your websocket handler instead of a channel. The Rust SDK
works the same way: `client.producer(stream, "collector-a")`, then `send(time_us, id, raw)`, and so
do the [Python](/guides/python) and [TypeScript](/guides/typescript) ones (call `flush` before `sync`).

## What happens on failover

**A collector dies.** Nothing to do. The other one was writing the same trades all along, and
there's no leader to elect. When the dead one comes back, start it with the same writer name; its
new producer starts a new epoch of that writer log.

**A node dies or stalls.** Both SDKs send a stream's appends to the same node so the two
collectors meet one dedup index. When that node goes, appends move to another node (the Rust SDK
also tries the next node when the first is slow to answer) and are still acknowledged
once 2 of 3 nodes hold them. During that move, the two copies of a trade can be accepted by two
different nodes within moments of each other, and then both are stored.

**A node restarts within the window.** On a cluster it rebuilds its window from the log as ids
that drop nothing, so a copy that arrives after the restart gets in, and the `Consumer` skips it.

## The consumer is the second line of defense

In those failover cases the log holds a trade twice. A Rust or Go `Consumer` still delivers it
once: it remembers the ids it delivered within the stream's window and skips later copies. It
keeps doing that when it moves between nodes, and after a restart from its committed position it
first reads back the window it had passed, so a copy that arrives after the restart is still
caught.

The consumer's window follows when the node accepted each batch, not your exchange timestamps.
Watch `DuplicatesSkipped()` (Rust: `duplicates_skipped()`): a steady trickle during node restarts
is normal, and those are copies your strategy never saw.

Readers without that state see both copies: a Go `Tail` or `Follow`, the CLI's `read`, and every
consumer of the Python, TypeScript, C and C++ clients, which have no dedup window of their own.
Make anything downstream of those idempotent on the trade id.

## Ordering across the two writers

Within one writer, events come in the order they were sent. Across the two collectors there's no
promised order. The stream holds whichever copy of each trade got in first, so it switches between
`collector-a` and `collector-b` as their latencies change, and a consumer can see trade 1,301 from
B before trade 1,300 from A. If your strategy needs strict trade-id order, reorder it downstream,
for example with a short buffer keyed by trade id or exchange time. See
[Ordering](/concepts/ordering).

## Choosing the window size

The window must be longer than the worst gap between the two handlers writing the same trade:
a reconnect plus replay, a GC pause, plus the SDK's append deadline (30 s by default) for a retry
that's still going. Five minutes (`300000`) is a sensible start for raw market data.

Then check memory at your peak message rate per stream:

| Where                      | Cost                                               | Default cap                               | At 5 minutes, the cap covers |
| -------------------------- | -------------------------------------------------- | ----------------------------------------- | ---------------------------- |
| Node (`dedup_max_entries`) | about 28 bytes per id where the stream is accepted | 8,000,000 ids per stream                  | about 26,000 ids/s           |
| Consumer                   | about 45 bytes per id                              | 1,000,000 ids, or the nodes' cap if lower | about 3,300 ids/s            |

Past a cap, the oldest quarter of the ids is dropped and the window gets shorter for that stream.
Each node also caps the ids of all its streams together (`dedup_max_total_entries`): 32,000,000
by default (about 900 MB), or fewer under a cgroup memory limit: as many as fit in an eighth of
it. Past it, every stream's window gets shorter.
For a busy stream, raise the consumer's cap before its first poll, up to the nodes' cap:

```go
c.SetDedupMaxEntries(4_000_000) // Rust: consumer.set_dedup_max_entries(4_000_000)
```

and watch `DedupOverflowed()` (Rust: `dedup_overflowed()`): anything above zero means ids left
the window early. Node settings are in [Configuration](/reference/config).

## What it does not do

- **No dedup until you set `dedup_window_ms`** on every node.
- **Not past the window.** A trade id seen again after the window is a new event.
- **No merge of partial messages.** The first copy wins as sent. If the two handlers format the
  same trade differently, readers get whichever arrived first.
- **No cross-writer ordering**, as above.

More on the layers of dedup in [Deduplication](/concepts/dedup).
