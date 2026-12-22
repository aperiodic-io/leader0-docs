---
title: leader0 vs Chronicle Queue for tick data
description: Chronicle Queue vs leader0 for storing and replaying tick data, on hosts, replication, latency and licensing, and when Chronicle Queue is the better fit.
---

Chronicle Queue is a Java library that persists messages to memory-mapped files on one machine,
with no broker, and readers on that machine get them in under a microsecond by its own account.
Copying a queue to other hosts is an Enterprise feature. leader0 is a networked broker with readers
anywhere on the network; storing every event on three nodes is in its Enterprise edition too. Pick Chronicle Queue
when writer and readers share a host and the JVM, and latency is the priority. Pick leader0 when
readers on other hosts need the record, or, with Enterprise, when it has to survive a dead machine.

## Side by side

:::note[Which edition]
The leader0 column describes a three-node cluster, which is in the [Enterprise edition](/editions). The
open-source edition (Apache-2.0) runs on one node, with no replication or failover.
:::

|                           | Chronicle Queue                                                                              | leader0                                                                        |
| ------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Shape                     | A library in your process; data in memory-mapped files                                       | A broker; clients connect over TCP                                             |
| Where readers run         | The same host, or a host the queue is replicated to                                          | Anywhere that reaches the nodes                                                |
| Copies                    | One host in open source; TCP/IP replication to other hosts in Enterprise                     | One node in open source; three nodes, fsync on 2 before the ack, in Enterprise |
| Network file systems      | Not supported; replication is the supported multi-host option                                | Not needed                                                                     |
| Retention                 | Files roll by cycle (hourly, daily and others) and are kept forever by default               | Per-stream byte and age limits, tiering to an object store                     |
| Duplicates from A/B feeds | Not built in; your application drops them                                                    | Dropped at ingest by dedup id, within a window                                 |
| Clients                   | Java; a C++ version is available from Chronicle                                              | Rust, Go, Python, C, C++ and TypeScript                                        |
| Licence                   | Apache-2.0; Enterprise (commercial) adds replication, encryption, timezone rollover and more | Apache-2.0 for one node; Enterprise (commercial) adds clustering               |

## One host versus three

Chronicle Queue's speed comes from having no broker and no network in the path: the writer appends
to a memory-mapped file and a reader on the same host reads it. Its README reports sub-microsecond
latency between JVMs on one machine. The flip side is that the open-source queue lives on that one
machine. Chronicle doesn't support network file systems; the supported way to get the data onto
another host is Queue Enterprise's replication, which copies every message from a source queue to
one or more sinks over TCP/IP, in the same order on each.

A leader0 cluster (Enterprise) pays a network round trip and, by default, two fsyncs for each ack, so its latency is in milliseconds.
In return, an acknowledged event is already on two machines in different failure domains, and a
reader can resume from its cursor on any node. See [What an ack means](/concepts/durability).

## Retention and history

A Chronicle queue rolls to a new file on a cycle you pick when you create it, and keeps files until
your code deletes them (a `StoreFileListener` helps). leader0 trims each stream by bytes or age,
per stream or per class of streams, and can keep a class readable from S3 long after it leaves the
nodes' disks. See [Retention and stream classes](/operate/retention).

## When to pick Chronicle Queue

- Writer and readers run on the same host, in the JVM, and you want the lowest latency between them.
- You want a journal inside your process rather than a broker to run.
- Your firm already licenses Chronicle Enterprise, so replication is paid for.
- You need a C++ and Java pair on one machine.

The two also combine: Chronicle Queue (or shared memory) inside the box, and leader0 for the
durable, cross-host record.

## FAQ

### Is Chronicle Queue open source?

Yes, under Apache-2.0. Replication between hosts, encryption and several other features are in
Chronicle Queue Enterprise, the commercially supported edition.

### Can leader0 match Chronicle Queue's latency?

No. A leader0 cluster waits for two nodes' disks before the ack, and its p99 is in milliseconds. In the
public benchmark it delivered at a p99 of 9.75 ms under a real-time market-data load, with fsync
within 100 ms of the ack; see the
[benchmark repository](https://github.com/aperiodic-io/market-message-broker-benchmarks).

### How do I read tick data from leader0 on another machine?

Open a consumer or a tail against any node with a cursor or a start time. The cursor means the same
on every node, so a reader that fails over continues where it was. See
[Reading](/concepts/reading).

## Sources

Fetched 16 December 2026.

- Chronicle Software, [Chronicle Queue README](https://github.com/OpenHFT/Chronicle-Queue): library,
  memory-mapped files, latency between JVMs, roll cycles, retention, network file systems,
  Enterprise features, licence.
- Chronicle Software, [Chronicle Queue Enterprise](https://chronicle.software/queue-enterprise/):
  replication from a source queue to sinks over TCP/IP.
- [Market-data broker benchmark](https://github.com/aperiodic-io/market-message-broker-benchmarks).
