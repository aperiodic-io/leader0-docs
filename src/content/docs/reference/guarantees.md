---
title: Guarantees and limits
description: What a leader0 ack guarantees, what it trades away compared with a consensus log, the known limits, and how the guarantees are tested.
sidebar:
  order: 3
---

This page is the contract: what leader0 promises once it acknowledges a write, what it
deliberately doesn't promise, and what isn't built. If you're comparing it with Kafka, Iggy or
another log built on consensus, read the middle section first.

:::note[One node or several]
Guarantees that involve more than one node (copies in several failure domains, failover, repair,
placement) are the [Enterprise edition](/editions)'s. The open-source edition runs on one node: an ack means the
batch is fsynced there.
:::

## What an ack guarantees

**Durable on k failure domains.** An ack with `copies = k` means the batch is fsynced on `k`
nodes whose failure-domain labels differ. The ack names those nodes (a bitmask). With the
default `flush_delay_ms: 0`, every one of those copies was on disk before the ack. With write
caching, the batch was written on `k` nodes and their fsyncs follow shortly; durability then
rests on the copies, not on any one disk. See [Durability](/concepts/durability).

**Order per writer.** Each writer log, `(stream, writer, epoch)`, has one producer that numbers
its own events from 0. Within a writer log, order is sequence order, with no gaps: a reader
stops at a gap and waits for it to fill rather than skip it. The SDKs' producers never leave
gaps.

**Retries are idempotent.** A batch's identity is `(stream, writer, epoch, first_seq)`. Sending
the same bytes again, to any node, stores nothing new. So a client that retries until it gets
an ack stores each batch once.

**One producer per writer name.** A node takes no new batch for an epoch below the newest it
holds durable for that writer, and a retry of such a batch is refused too. A restarted
producer starts a new epoch, and the old one is fenced. Repair and hand-off copy what a peer
already held, so they aren't fenced.

**Unknown means maybe.** A batch whose append returned `Unknown` (a timeout, a node down) may
still exist. The client retries the same bytes; repair spreads whatever copies exist. If a node's
own write fails after it already sent the batch to its peers, the node is fenced: it takes no
more writes until it restarts, in a new incarnation, and repair then settles what it held.

**Convergence.** Every node that holds a stream converges, through repair, to the union of all
copies. Given the same content, every node returns the same read order: event time, then
writer, epoch and sequence. A repair pass also sends a peer again a batch whose reply was lost.
It moves on past a log the peer refuses for good, and stops after a bounded number of batches
or about 64 MiB, so one refused log can't hold up the rest.

**Owned streams close to plain writers.** Once a node has promised an owned stream to an owner,
it takes no batch from a plain (non-owner) writer on that stream, from a client or a peer,
until the stream is deleted. Such a writer gets a bare `Rejected`. A retry of a batch the node
already holds is still a duplicate, and repair and hand-off still copy batches acknowledged
before the promise.

**Dedup when you turn it on.** With `dedup_window_ms` set, an event whose dedup id the
accepting node saw within the window is dropped. Write-path dedup is per node and best effort:
after a failover, an id can be stored twice. The SDKs' consumers drop such copies within the
window. See [Dedup](/concepts/dedup).

## What's traded away

leader0 takes consensus off the data path. Any node accepts any write, and no leader assigns
offsets. That buys you writes that keep working through a node failure with no election and no
failover pause. It costs three things a consensus log (a Kafka partition, an Iggy partition
under Viewstamped Replication) gives you:

**One total order across producers.** The only total order is per writer. Across writers, a
reader merges by event time, which your source supplies. Late events are possible, so a reader
has to decide when it has seen "enough". Each writer log's frontier is exposed to help with
that; finalized watermarks are not built. See [Ordering](/concepts/ordering).

**Linearizable consumer offsets.** A reader group's position is stored on every node and
replicated like data. It isn't a consensus value. (A Raft control plane exists, but it
holds the node list and similar cluster state, off the data path.)

**Reads that never go backwards across nodes.** A read from one node covers what that node
has. After repair, all nodes agree, but a reader that switches nodes can see less on the second
one for a moment. There's also a narrow window where a node serves a batch that loses a
conflict (below) before it learns of the conflict, one round trip later. A "read committed"
mode that only shows acknowledged batches is not built. See [Reading](/concepts/reading).

## Known limit: two contents under one batch identity

**Two different contents sent under one batch identity can lose an acknowledged batch.**

When two nodes hold different bytes for the same `(stream, writer, epoch, first_seq)`, it's a
conflict. The minority gives its bytes up for the majority's, by head count. If `copies` was
not a majority of the stream's nodes, or a disk was lost, the majority can be the bytes that
were never acknowledged, and the acknowledged ones are given up.

The SDKs never do this: a retry is the same bytes, and after a refused batch or an unknown
outcome they move on to a new epoch. It takes breaking "one producer per writer name":

- two running producers given the same writer name and epoch (for example two feed handlers
  configured identically by hand), or
- an application that saves `(epoch, seq)`, restarts, and sends **different** bytes for a
  batch whose outcome was unknown.

If you resume from a saved position, resend exactly the same bytes for that batch, or start a
new epoch. Use one writer name per running producer, as in
[Redundant collectors](/guides/redundant-collectors).

Until a node learns of the conflict, the stream's nodes can also go on serving different bytes
for that batch: repair compares where each log ends, not what it holds. The cluster doesn't
detect or settle this beyond the above, so avoiding it is the writer's responsibility.

`leader0_contested_batches` counts batches a node is holding back while such a conflict is
settled.

## Not implemented

- **Placement is a hash.** A stream sits on `target_copies` nodes chosen by a hash, one per
  failure domain. It moves only when the node list changes: you give a new one, or, with
  `replace_after_ms` set, the control plane drops a node that stays unreachable. There's no
  rebalancing by load or size, and no rack or zone awareness beyond the labels. See
  [scaling](/operate/scaling).
- **Storage is one log per node.** The cold tier for selected streams is the object store;
  every other stream lives only on the nodes' disks. The off-site archive is a copy for a
  restore, not something reads use while the cluster runs.
- **Tokens are static config.** No issuing, expiring or revoking without a restart. No per-writer authorization inside a stream.
- **A feed of several streams starts at "now"** and has no position to resume from. A feed of
  one stream from a cursor has both resume and failover.
- **Repair follows each peer's log** from a cursor kept across restarts (a new data directory
  starts from 0). It doesn't compare Merkle ranges.
- **At most 32 nodes** in a cluster (Enterprise), and one in the open-source edition.
- **Write-path dedup is per node.** No cluster-wide dedup decider will be built.

## How this is tested

leader0's guarantees were modelled before they were built, and each is checked at several
levels:

| Method                       | What it checks                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Model checking**           | Each protocol (replication and dedup, repair, deletes, placement and moves, node replacement, the write gate, crash recovery of a segment and a segment roll, consumers' positions) as a model explored exhaustively over small clusters: every interleaving of messages, power losses and disk losses. Each rule is also turned off to show the model then fails.              |
| **Property and model tests** | The real code against reference models: the store, the WAL, the dedup window, retention, deletes, placement, live feeds. Random operations, crashes and restarts.                                                                                                                                                                                                               |
| **Kani proofs**              | Bounded proofs over every byte pattern for the on-disk decoders (records, manifest slots, index files) and the off-site archive's chunks, pack indexes and manifests.                                                                                                                                                                                                           |
| **Deterministic simulation** | Three real nodes and a client in one process on a simulated network, every choice from one seed: partitions, black holes, slow links, then heal, then check the client's history. A failure replays exactly.                                                                                                                                                                    |
| **Jepsen**                   | Five or more real nodes in Docker under partitions, `SIGKILL` with a filesystem that loses un-fsynced writes, `SIGSTOP`, clock skew and jumps, a full disk, a wiped data directory, membership changes and whole-cluster restarts, alone and combined. Checks that nothing acknowledged is lost, nothing refused is read, nothing is stored twice, logs are dense and in order. |
| **Real-process scenarios**   | Feature files driving real `leader0-node` processes: kills, restarts, upgrades and rollbacks, TLS, tokens, memory limits.                                                                                                                                                                                                                                                       |
| **Fuzzing**                  | The decoders of frames, batches, control messages and archive files.                                                                                                                                                                                                                                                                                                            |

What's public: the [public repository](https://github.com/aperiodic-io/leader0) holds the
one node's protocol models (`crates/models`), the property and model tests, the Kani proofs, the fuzz
targets, its real-process scenarios (the feature files), and
[spec/README.md](https://github.com/aperiodic-io/leader0/blob/main/spec/README.md), which says
what each check covers and to what bound. What isn't: the cluster's models and tests, the
Jepsen suite and the deterministic simulation belong to the Enterprise edition. spec/README.md
describes them, but you can't run them yourself.

What isn't covered, by the authors' own account: Jepsen doesn't inject fsync failures, torn
writes, bit rot or packet-level faults, and doesn't exercise the control plane's automatic
replacement of a node or the Go client. A Jepsen run that finds nothing proves nothing beyond
its schedule. Model checking covers small clusters, not every size.
