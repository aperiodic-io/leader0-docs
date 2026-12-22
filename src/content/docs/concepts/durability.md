---
title: What an ack means
description: What happens between an append and its ack, what the ack promises, and how write caching changes that promise.
sidebar:
  order: 2
---

This page explains exactly what has happened to your batch when the SDK says it's acknowledged,
and the one setting that weakens that promise for speed (write caching). Read it before you
decide how much to trust an ack in production.

:::note[One node or several]
On the open-source edition's one node, an ack means the batch is fsynced on that node. The copies on
other nodes described here, and write caching, are in the [Enterprise edition](/editions).
:::

## The write path

1. **The producer sends a batch to one node.** Any node takes any write. The SDK sends a stream's
   appends to one of that stream's nodes, so the batch is stored where it's sent.
2. **That node writes it to its own log** and, at the same time, sends the same bytes to one peer
   in each other failure domain. Nothing is re-encoded: the bytes on disk are the bytes the
   producer sent.
3. **Each node commits in groups.** A dedicated thread takes every append that queued up while the
   last fsync ran, writes them with one `write`, and syncs them with one `fdatasync`. Syncs per
   second are bounded by the disk, not by the request rate. Under load (a group of at least
   `commit_siblings` batches, 4 by default), the next group waits up to `commit_delay_us`
   (4,000 µs by default, and never longer than the last fsync took) so more appends share it.
4. **The ack goes back once enough failure domains report a durable copy.** The remaining copy is
   finished in the background, and [repair](/concepts/leaderless) fills it in if anything
   was missed.

```text
producer ──► node A ─┬─► A: write + fsync
                     ├─► B: write + fsync ─► "durable"
                     └─► C: write + fsync ─► "durable"
          ◄── ack as soon as 2 domains hold it (A plus whichever peer is first)
```

## How many copies

Two numbers matter:

| Setting                       | Default                            | Meaning                                                               |
| ----------------------------- | ---------------------------------- | --------------------------------------------------------------------- |
| `target_copies` (node config) | 3, or the number of nodes if fewer | How many nodes hold each stream.                                      |
| Copies the producer asks for  | 2, or 1 on a one-node cluster      | How many distinct failure domains must hold the batch before the ack. |

So on a standard 3-node cluster, an ack means the batch is on 2 of its 3 nodes, and those two are
in different failure domains. Each node's domain is the `domain` key in its config (`init` writes
`domain-0`, `domain-1`, …). Two nodes that share a domain label count as one copy.

## The ack receipt

Every ack carries a small receipt:

| Field    | Meaning                                                                                                                                                                                                                                            |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status` | `Ok`, `Duplicate` (identical batch already stored: same guarantee as `Ok`), `Conflict` (other bytes under the same batch identity), `Unknown` (fewer copies than asked; safe to retry the same bytes), `Rejected` (refused before any side effect) |
| `copies` | Distinct failure domains holding a durable copy when the node replied                                                                                                                                                                              |
| `nodes`  | Bitmask of the node ids that confirmed a copy                                                                                                                                                                                                      |
| `crc`    | A checksum naming the batch the node stored                                                                                                                                                                                                        |

The SDK's producer reads this for you: `sync` returns once every batch so far is acknowledged at
the copies it asked for. A receipt with `copies` 2 and `nodes` `0b11` means two copies, on nodes 0
and 1. One node answers `copies` 1 and `nodes` `0b1`.

## When an append doesn't get an ack

If the node times out, the connection drops, or the ack says `Unknown`, the SDK sends the **same
bytes** to the next node and keeps trying until its append deadline (30 s by default), backing off
from 25 ms up to 1 s between rounds. Because the bytes are identical, a batch that was stored
after all is recognized as a duplicate and not stored twice. See
[Handling append failures](/guides/append-failures) for the three ways a batch can fail.

## Write caching: faster acks, weaker promise

Write caching is in the [Enterprise edition](/editions), because it rests on copies on other nodes.

By default (`flush_delay_ms: 0`) a node fsyncs before it counts its copy. That's the promise
above: **acknowledged means fsynced on two nodes in different failure domains.**

With `flush_delay_ms` above 0, a node counts its copy once the batch is written to the operating
system, and fsyncs later: within `flush_delay_ms`, or sooner once `flush_bytes` (8 MiB by default)
are unsynced. It's the same idea as Redpanda's write caching.

```json
{ "flush_delay_ms": 100 }
```

:::caution[What you give up]
With write caching, an acknowledged batch can sit in page cache, not on disk, for up to
`flush_delay_ms`. A process crash doesn't lose it (the kernel still writes it out). A power loss
or kernel crash on the nodes holding its copies, inside that window, can. Durability then rests
on the copies being on machines that don't lose power together, which is why failure domains
matter even more here.

Under write caching a node also syncs before it vouches for what it holds. When a node that is
handing a stream off asks a peer which batches it lacks, the peer fsyncs before it answers, so
the hand-off never gives up its own copy on the word of data a power cut could still take back.

The open-source node refuses write caching: with a single copy, a power
cut would lose what it acknowledged.
:::

The public [benchmarks](https://github.com/aperiodic-io/market-message-broker-benchmarks) ran
leader0 on three nodes (Enterprise) with write caching on, fsync within 100 ms, which is the setting to compare against
other brokers' write caching or default (non-fsync) modes. If you need "fsynced on two disks
before ack", leave `flush_delay_ms` at 0 and expect higher latency.

## The write gate

A failed write or fsync is fatal on purpose: the node stops taking writes and exits, so its
supervisor restarts it and recovery checks the log. A node must therefore never find out its
disk is full by running out. The write gate refuses new writes first:

- **Disk.** A client's append, or a peer's new copy, is refused while the data volume has less
  free than `disk_reserve_bytes` (default: two segments), counting writes already admitted.
- **Memory.** The same happens while available memory is under `memory_reserve_bytes` (default: a
  tenth of the cgroup's memory limit, or off without one).
- **What still runs.** Repair keeps copying acknowledged data until it would eat into half the
  reserve, and retention and deletes always run, since they free the space that reopens the gate.

A refused append gets the answer `Unknown` with no copy, so the SDK fails over and retries until
its deadline: a full node slows writes down instead of losing them. Watch
`leader0_write_gate_closed` and `leader0_write_gate_refused_total` in
[Monitoring](/operate/monitoring). Setting either reserve to `0` turns that half of the gate
off.

A write that fails locally after the node had already sent the batch to its peers has another
effect: the peers took the node for a holder of that batch. So the node fences itself: it takes
no more writes until it restarts, in a new incarnation, which voids what the peers recorded.

## What it does not do

- An ack doesn't mean every node has the batch yet. The third copy lands in the background or
  through repair. A read from the node that's missing it won't see it until then.
- An ack doesn't mean readers can see it already, or in a particular order relative to other
  writers. See [Ordering](/concepts/ordering).
- Under write caching, an ack is not an fsync. See above.
- A volume that reports no size (some FUSE filesystems) can't be measured, so the disk half of
  the gate stays open there and the node warns at startup.
