---
title: leader0 vs Aeron Archive and Aeron Cluster
description: How Aeron, Aeron Archive and Aeron Cluster compare with leader0 for market data, where Aeron wins on latency and total order, and how they combine.
---

Aeron is a messaging transport (UDP unicast, UDP multicast and IPC); Aeron Archive records its
streams to disk and replays them; Aeron Cluster runs Raft-replicated state machines that put many
clients into one ordered log. leader0 is a replicated broker for durable, many-stream capture. They
solve different problems, and one design can use both: Aeron on the hot path where microseconds
count, leader0 as the durable, deduplicated record that every reader can resume from on any node.
If you need one total order (a matching engine, a sequencer), that's Aeron Cluster, not leader0.

## Side by side

:::note[Which edition]
The leader0 column describes a three-node cluster, which is in the [Enterprise edition](/editions). The
open-source edition (Apache-2.0) runs on one node, with no replication or failover.
:::

|                           | Aeron (with Archive and Cluster)                                                             | leader0                                                            |
| ------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| What it is                | A transport; Archive and Cluster are modules on top                                          | A replicated broker: storage, replication and reads in one binary  |
| Transport                 | UDP unicast, UDP multicast, IPC on one host                                                  | TCP, optionally TLS                                                |
| Latency target            | Microseconds, by its own description                                                         | Milliseconds: the ack waits for two disks                          |
| Durability                | Archive writes recordings on its own host; `aeron.archive.file.sync.level` chooses 0, 1 or 2 | fsynced on 2 of 3 nodes in distinct failure domains before the ack |
| Second copy               | Replicate a recording from one Archive to another                                            | Built in: three copies, repaired in the background                 |
| Order                     | Cluster sequences many clients into a single replicated log                                  | Exact per writer; no single order across writers                   |
| On a node failure         | Cluster elects a new Raft leader                                                             | No election; the client resends to another node                    |
| Replay to a late joiner   | Replay a recording, then merge with the live stream                                          | Read from any cursor or time, then keep tailing                    |
| Duplicates from A/B feeds | Not built in; your application drops them                                                    | Dropped at ingest by dedup id, within a window                     |
| Clients                   | Java, C, C++ in the repository; .NET separately                                              | Rust, Go, Python, C, C++ and TypeScript                            |
| Licence                   | Apache-2.0; Aeron Premium (commercial) adds features such as DPDK kernel bypass              | Apache-2.0 for one node; Enterprise (commercial) adds clustering   |

## Archive: recording on one host

Aeron Archive records a stream on the host where the Archive runs and replays it from a position.
Its replay merge lets a late subscriber replay a recording and then cut over to the live stream, which
is the same job a leader0 tail does. You choose how hard it syncs: level 0 writes to the page cache,
level 1 forces data pages to disk, level 2 also forces file metadata. A second copy comes from
replicating the recording to another Archive, which Aeron's docs describe for near real-time backups.

leader0 makes the copies part of the write: a batch is acknowledged once two nodes in different
failure domains have fsynced it, the third copy follows, and peers repair whatever a node missed. A
reader's cursor is valid on every node, so a reader doesn't care which host died. See
[What an ack means](/concepts/durability).

## Cluster: one total order

Aeron Cluster runs your service as a replicated state machine on Raft. It puts multiple client
connections into a single replicated log, so every node applies the same inputs in the same order.
Aeron's docs list hosting central limit order books and RFQ logic among its uses. When the leader
fails, a new one is elected.

leader0 doesn't do this and doesn't try to. Each writer's events are exactly ordered, but there's
no single order across writers. That's the trade that removes the leader. See
[Ordering](/concepts/ordering).

## How they fit together

```text
exchange ─► feed handler ─► Aeron IPC / multicast ─► strategy (microseconds)
                     └────► leader0 (2 of 3 fsync) ─► archiver, backtests, late readers
```

The strategy reads from Aeron. The same feed handler appends to leader0, which holds the record
every other reader needs: replay from a point in time, resume after a crash on another machine,
history in object storage. Run two feed handlers with dedup on and leader0 keeps one copy of
each event.

## When to pick Aeron

- You need microsecond latency inside a host, or multicast fan-out on a LAN.
- You need one total order across many senders: Aeron Cluster.
- Your system is a matching engine, RFQ engine or other state machine that must be replicated.
- Your stack is Java, C++ or .NET and you want a library in your process rather than a broker.

## FAQ

### Is leader0 a replacement for Aeron?

No. leader0's p99 is in milliseconds because it waits for two disks before the ack. Use Aeron or
shared memory for the microsecond path and leader0 for the durable record. See
[Is leader0 a good fit?](/fit).

### Does Aeron Archive replicate recordings?

Yes: an Archive can replicate a recording from a source Archive to a destination Archive, with the
option to follow on with the live stream when the source is multicast. leader0 replicates every write to its stream's nodes as
part of the append.

### Can leader0 give me a total order like Aeron Cluster?

No. leader0 orders each writer's events exactly. If several writers feed one stream, sort by the
exchange's own sequence or timestamp in the reader, or use a sequencer such as Aeron Cluster.

## Sources

Fetched 16 December 2026.

- Aeron, [aeron.io](https://aeron.io/): "microsecond latency".
- Aeron, [README](https://github.com/aeron-io/aeron): transports, clients, licence, Archive, Cluster,
  Aeron Premium.
- Aeron, [Archive overview](https://aeron.io/docs/aeron-archive/overview/) and the
  [aeron-archive README](https://github.com/aeron-io/aeron/tree/master/aeron-archive): recording,
  replay, replay merge, replication, file sync levels.
- Aeron, [Cluster overview](https://aeron.io/docs/aeron-cluster/overview/) and
  [Raft consensus in Aeron Cluster](https://aeron.io/docs/aeron-cluster/raft-consensus/): the single
  replicated log, use cases, leader election.
- leader0, [Guarantees and limits](/reference/guarantees).
