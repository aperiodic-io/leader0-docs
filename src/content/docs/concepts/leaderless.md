---
title: How a cluster works without a leader
description: How appends, replication, repair, placement and failover work with no partition leader, and what that design gives up.
sidebar:
  order: 7
  badge:
    text: Enterprise
    variant: default
---

:::note[Enterprise edition]
This page describes a cluster, which is in the [Enterprise edition](/editions). The open-source edition runs on one
node: writers number their own events there too, but there are no peers to copy to.
:::

This page walks through a leader0 cluster end to end: where a write goes, how nodes catch up,
where streams live, what the optional control plane does, and what you trade away compared with a
consensus-replicated log like Kafka with KRaft or Redpanda with Raft.

## The idea

In a Raft- or Paxos-replicated broker, every partition has a leader. All writes go through it,
it picks the order, and when it dies the others elect a new one before writes continue.

leader0 doesn't need one, because the order is already decided by the time a write arrives. Each
writer log has exactly one producer, and the producer numbers its own events
([Streams, writers and events](/concepts/streams)). There's nothing for the nodes to agree
on, so any node can take any append.

```text
    Raft-style (per partition)                 leader0 (per writer log)

client ─► leader ─► follower                client ─► any of the stream's nodes
            │ fsync   │ fsync                           ├─► own log: write + fsync
            │ commit at quorum                          ├─► peer B: write + fsync
            ▼                                           └─► peer C: write + fsync
          ack                                      ack once 2 failure domains hold it

failover: elect a new leader                failover: send the same bytes to the next node
```

## Writes

1. The producer sends a batch to one of the stream's nodes.
2. That node writes it to its own log and, in parallel, sends the same bytes to one peer in each
   other failure domain.
3. It acks once the copies the producer asked for (2 by default) are durable in distinct domains.
   See [What an ack means](/concepts/durability).

A node that doesn't hold the stream still answers: it passes the request to one that does and
returns the answer, at the cost of one more hop. The SDKs ask where a stream lives and send there
directly.

## Failover

If the node doesn't answer, or answers `Unknown`, the client sends the **same bytes** to the next
node. There's no election to wait for: the cost is the client's request timeout (1.5 s by default)
before it moves on. In the failover run of the
[public benchmark](https://github.com/aperiodic-io/market-message-broker-benchmarks), that put
publish p99 at 2.3 s. If the first node had stored the batch after all, the copies have the same
identity and count as one.

This is the whole failover story on the write path. On the read side, a cursor is valid on every
node, so a consumer moves to another node and continues.

## Repair (anti-entropy)

Replication can miss a copy: a peer was down, a connection dropped, the ack went out at two copies
and the third never landed. Repair closes those gaps.

- Each node follows each peer's log from where it last looked, and compares only the writer logs
  that changed since. Writer logs are append-only, so "how far does each node have this log" is
  enough to know what's missing; there are no Merkle trees.
- It runs every `repair_interval_ms` (default 1,000 ms).
- A node also sends a peer again the batches it sent whose replies never came back. A pass rotates
  past a log the peer refuses for good, so one such log can't hold up the rest, and stops at a
  bounded number of batches or about 64 MiB. The next pass goes on from there.
- A node that restarts, or comes back empty, pulls everything it lacks. In testing, a node killed
  with `kill -9` and restarted logged `repair pulled missing batches` and served every event
  written while it was down.

Every node holding a stream ends up with every copy of it, so given the same content, reads are
the same everywhere.

## Placement

A stream lives on `target_copies` nodes (3 by default), or a class's own `copies`. Which nodes is
decided by a hash of the stream name and each node's id (rendezvous hashing), with one node per
failure domain. Every node computes it from the node list (its config's, or the newest one
`leader0-node place` gave), so there's nothing per stream to store or agree on. Adding a node
gives it a share of streams without shuffling streams between the others.

In a 3-node cluster with three failure domains, every node holds every stream.

To add or remove nodes, give every node a new list with `leader0-node place`. Lists are
versioned, a node that missed the command picks up the newest from a peer, and streams then move
by themselves. A node that stops being one of a stream's nodes asks each of its new nodes which of its batches
they lack, hands those over, and only then gives the stream up. Under write caching, a node
answering that question syncs before it answers (see
[What an ack means](/concepts/durability)). See [Scaling](/operate/scaling).

## The control plane, off the data path

With `control: true` on every node, the nodes also run a Raft log among themselves. It holds
the little cluster state that does need agreement: if you set `replace_after_ms`, the decision to
drop a node that's been unreachable that long from the node list. See
[Add, remove and replace nodes](/operate/scaling). It's never on the write or read path:
appends, acks, repair and reads don't wait for it.
With `control: false` (the default) there's no Raft at all.

## What's traded away

Compared with a consensus-replicated log, leader0 gives up:

- **One order across producers.** The only total order is per writer. See
  [Ordering](/concepts/ordering).
- **Consensus consumer offsets.** A group's committed position is stored on every node, durable
  on a majority of the copies it makes at once and taken to the rest by repair, not agreed through
  a leader.
- **Reads that never go backwards across nodes.** A read covers what that node has. Switch from a
  node that has a batch to one still repairing, and that batch isn't there yet. After repair all
  nodes agree.

In return it guarantees:

- An acknowledged batch with `copies = k` is fsynced on `k` nodes in different failure domains
  (with write caching off).
- Per writer log, order equals sequence order, with no gaps a cursor will skip.
- Exact retries are idempotent on any node.
- A writer name is one producer at a time: a node takes no batch from an older epoch of a writer
  once it holds a newer one.
- A node whose own write fails after it has fanned a batch out takes no more writes until it
  restarts, so peers never count on a copy it doesn't have.
- A batch whose ack was `Unknown` may still exist; the client retries the same bytes and repair
  spreads whatever copies exist.

### Known limit: two contents under one batch identity

A batch's identity is `(stream, writer, epoch, first sequence)`. If two different batches are sent
under the same identity, the nodes treat it as a conflict and the majority's bytes win. When the
ack's copies aren't a majority of the stream's nodes, or a disk was lost, the majority can be the
bytes that were never acknowledged, and **the acknowledged batch is the one dropped**.

The SDK producers never do this: a retry is always the same bytes, and after a refused or unknown
batch they move to a new epoch. It takes an application that breaks "one producer per writer":
two processes given the same writer and epoch (`producer_at` in Rust), or one that resumes at an
`(epoch, seq)` it saved and sends different events for a batch whose outcome it didn't know. If you
resume a writer yourself, resend the exact same bytes or start a new epoch.

Until a node learns of the conflict, the stream's nodes can also go on serving different bytes
for that batch: repair compares where each log ends, not what it holds. The cluster doesn't detect
or settle this beyond the majority rule above, so avoiding it is the writer's job.

## Limits

- Every node must have the same node list, `target_copies` and per-class `copies`. Nothing checks
  configs against each other; use `leader0-node place` so nodes go by one list.
- Placement doesn't move streams by load or size. It moves them when the node list changes.
- Failure-domain awareness is the `domain` label in each node's config and nothing more. Nodes
  that share a label count as one copy.
- A cluster of three is never shrunk to two automatically: a dead node stays down until it's back
  or you act.

The full design, with the models and tests behind each rule, is in
[ARCHITECTURE.md](https://github.com/aperiodic-io/leader0/blob/main/docs/ARCHITECTURE.md).
