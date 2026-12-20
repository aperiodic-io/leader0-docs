---
title: Handling failed appends
description: What a producer keeps in flight, why acks arrive oldest first, the three ways an append can fail, and what to do about each.
sidebar:
  order: 7
---

Most appends just succeed: the SDK retries timeouts and dead nodes for you, and a retry is never
stored twice. This page covers the rest: what's in flight, the three ways a batch can still fail,
and what your code should do in each case.

## What's in flight

A producer doesn't wait for one batch's ack before sending the next. It keeps up to **128
batches, or 8 MiB**, waiting for acks. When either limit is reached, `flush` waits for the oldest
ack before sending more.

|                            | Rust                          | Go                 |
| -------------------------- | ----------------------------- | ------------------ |
| Batches in flight, at most | `MAX_IN_FLIGHT` (128)         | `MaxInFlight`      |
| Bytes in flight, at most   | `MAX_IN_FLIGHT_BYTES` (8 MiB) | `MaxInFlightBytes` |
| Events per batch           | `MAX_BATCH_EVENTS` (4,096)    | `MaxBatchEvents`   |
| Bytes per batch            | `MAX_BATCH_BYTES` (1 MiB)     | `MaxBatchBytes`    |
| Batches waiting right now  | `producer.in_flight()`        | `p.InFlight()`     |

### Acks arrive oldest first

Outcomes are reported in the order batches were sent, through `flush` and `sync`. A batch's ack
is reported only once every batch before it has settled, so one slow batch holds back the acks
of those behind it. That's head-of-line blocking, the same as Kafka's acks, and it's what lets
you reason about "everything up to here is durable".

In Go you can also learn of acks without waiting: `p.Reap()` takes the outcomes that have
already arrived, and `p.Oldest()` gives you a channel to `select` on alongside your own, whose
value you hand to `p.Reaped(err)`.

## Batching without linger

There's no linger setting. Call `flush` as often as you like, even after every event. While one
of the producer's appends is unanswered, a `flush` doesn't send a tiny batch of its own: its
events join one held batch, up to the batch limits, which goes out as soon as nothing is
unanswered. A quiet feed gets per-message latency; a burst goes out as a few large batches.

Once sent, a batch never changes. A retry carries the very same bytes, which is why a retry is
stored once. Each `flush` still gets its own outcome, reported in order.

## Retries you don't see

When an attempt times out or a node is down, the SDK sends the same bytes to the next node. Each
round over the nodes waits longer than the one before: 25 ms, doubling up to 1 s, with jitter, so
a node that's busy isn't flooded. This goes on until the batch settles or the **append deadline**
passes (30 s by default; Rust `set_append_deadline`, Go `AppendDeadline`).

The Rust SDK also hedges: when a node is slow to answer (four of its round trips, 25 ms at least),
it sends the same bytes to the next node too and takes the first answer that settles the batch.
The batch is still stored once. The Go SDK waits for `RPCTimeout` before it moves on.

## The three failures

| What happened   | Rust                  | Go                  | Stored?       | Sent again by the SDK? |
| --------------- | --------------------- | ------------------- | ------------- | ---------------------- |
| Refused         | `e.append_refused()`  | `ErrRefused`        | No            | No                     |
| Outcome unknown | `e.outcome_unknown()` | `ErrOutcomeUnknown` | Maybe         | No                     |
| Still in flight | `e.still_in_flight()` | `ErrStillInFlight`  | Not yet known | Yes                    |

The [Python](/guides/python) and [TypeScript](/guides/typescript) clients name the same three:
`Refused`, `OutcomeUnknown` and `StillInFlight` in Python, `RefusedError`, `OutcomeUnknownError` and
`StillInFlightError` in TypeScript.

### Refused

A node said no and nothing of the batch is stored, for example because its token may not write to
the stream, because the stream was deleted after the producer was created, or because a node
has promised the stream to an [owner](/guides/rust) (plain writers are refused from then on, with a
bare rejection, until the stream is deleted), or because a node holds a newer epoch of the
writer, which another producer under the same name took with a clock ahead of yours. The producer
carries on in a new epoch of its writer. After a bare rejection it asks the stream's nodes for
the newest epoch they hold of the writer and starts above it, so a clock that ran ahead refuses
you once, not until your own clock catches up. Batches you'd already sent after
the refused one are reported refused too, even if a node stored them: they sit past a gap in the
old epoch, and no reader reads them.

**What to do:** find out why (a token that may not write, or an owned stream, refuses the next batch too), then send
those events again if you still may. Reusing the same dedup ids is fine: a copy stranded past the gap
is never read, and the nodes forget its ids once the writer's new epoch arrives.

### Outcome unknown

An earlier attempt of this batch got no clear answer, and then the batch was refused. That
earlier attempt may have been stored. Batches sent after it in the same epoch get the same error.
The SDK doesn't send them again and moves to a new epoch.

**What to do:** decide what hurts more, a gap or a duplicate. If the stream has a dedup window
and you resend under the same dedup ids within it, a copy that did make it is dropped by the
nodes or skipped by the `Consumer`. Without a dedup window, a resend may store the events twice.

### Still in flight

No node settled the oldest batch before its append deadline: every node is down, or full. The
producer has already sent it again in its place, and it's still the oldest, so no later ack is
reported until it settles.

**What to do:** nothing about the data. Call `sync` again to keep waiting. Do alert on it,
because it means the cluster isn't taking writes.

## Matching on the error

Rust:

```rust
use leader0_client::{Error, Producer};

/// Waits for every batch sent so far. Returns how many failed for good.
async fn settle(producer: &mut Producer) -> Result<usize, Error> {
    let mut failed = 0;
    loop {
        match producer.sync().await {
            Ok(()) => return Ok(failed),
            Err(e) if e.still_in_flight() => {
                // The producer is already sending it again: wait some more.
                eprintln!("still in flight, waiting: {e:#}");
            }
            Err(e) if e.append_refused() => {
                // Nothing of this batch is stored. Send its events again if you still may.
                eprintln!("refused: {e:#}");
                failed += 1;
            }
            Err(e) if e.outcome_unknown() => {
                // It may be stored, or not. Sending again may store it twice.
                eprintln!("outcome unknown: {e:#}");
                failed += 1;
            }
            Err(e) => return Err(e),
        }
    }
}
```

Go:

```go
// settle waits for every batch sent so far and returns how many failed for good.
func settle(ctx context.Context, p *leader0.Producer) (int, error) {
	failed := 0
	for {
		err := p.Sync(ctx)
		switch {
		case err == nil:
			return failed, nil
		case errors.Is(err, leader0.ErrStillInFlight):
			// The producer is already sending it again: wait some more.
			log.Printf("still in flight: %v", err)
		case errors.Is(err, leader0.ErrRefused):
			// Nothing of this batch is stored. Send its events again if you still may.
			log.Printf("refused: %v", err)
			failed++
		case errors.Is(err, leader0.ErrOutcomeUnknown):
			// It may be stored, or not. Sending it again may store it twice.
			log.Printf("outcome unknown: %v", err)
			failed++
		default:
			return failed, err // ctx ended, or the client was closed
		}
	}
}
```

Each error from `sync` is one batch, so the loop keeps calling it until everything sent so far
has an outcome. Go errors are wrapped: always match with `errors.Is`.

The error doesn't say which events were in the failed batch. If you'll need to resend, keep what
you sent since your last clean `sync` and send that again under the same dedup ids. With a dedup
window on, the events that were already stored are dropped.

:::tip
In an [A/B collector setup](/guides/redundant-collectors) you can usually just log a failed
batch: the other collector wrote the same trades.
:::

## What it does not do

- **No ack for a batch past a stuck one.** Head-of-line order means a batch that's still in
  flight holds back every ack behind it.
- **No resend of refused or unknown batches.** The SDK only resends what is still in flight.
  Anything else is your decision.
- **`ctx` doesn't cancel an append.** In Go, a context bounds how long you wait, not the append.
  An append keeps going until it settles or you close the client; closing it ends the append
  with its outcome unknown.

See [What an ack means](/concepts/durability) for what a successful ack promises.
