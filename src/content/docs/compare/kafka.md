---
title: leader0 vs Kafka and Redpanda
description: How leader0 differs from Kafka and Redpanda on partitions, leaders, durability, duplicates and failover, including where they're the better choice.
sidebar:
  order: 1
---

Kafka and Redpanda are the default answer for durable streams, and for good reasons. This page
covers what's different about leader0 and when that matters for market data. Where Kafka or
Redpanda is the better choice, the page says so.

## The one-table version

:::note[Which edition]
The leader0 column describes a three-node cluster, which is in the [Enterprise edition](/editions). The
open-source edition (Apache-2.0) runs on one node, with no replication or failover.
:::

|                               | Kafka / Redpanda                                                                                                              | leader0                                                      |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Unit of order                 | A partition. Every write to it goes through its leader                                                                        | A writer's log. Each writer numbers its own events           |
| Who accepts a write           | The partition leader                                                                                                          | Any node                                                     |
| Partitions                    | Chosen up front. A hot key lands on one broker                                                                                | None. Every stream is its own log                            |
| Failover                      | Leader election: Redpanda's Raft election, or Kafka's controller noticing a dead broker                                       | No election. The client sends the same bytes to another node |
| Ack (default)                 | Kafka `acks=all`: every in-sync replica has the write _in memory_ (no fsync by default). Redpanda: fsynced on a Raft majority | fsynced on 2 of 3 nodes, in distinct failure domains         |
| Duplicates from two producers | Both stored. The idempotent producer only covers one producer's own retries                                                   | Dropped at ingest within the dedup window                    |
| Reader position               | An offset in a partition                                                                                                      | A cursor valid on every node                                 |
| Total order across producers  | Yes, per partition                                                                                                            | No: exact per writer, no single order across writers         |
| Ecosystem                     | Huge: Connect, Streams, Schema Registry, every language                                                                       | Rust, Go, Python, C, C++ and TypeScript SDKs                 |

## Partitions and hot symbols

In Kafka you pick a partition count when you create a topic. Partitioning by symbol works until
one symbol has a big day: its partition's leader takes all of it. Repartitioning means a new topic
and a migration.

leader0 has no partitions. A stream is cheap, so you make one per symbol or per venue and channel,
and each lives on three nodes chosen by a hash of its name. Idle streams don't cost RAM.

## Failover in the middle of a burst

When a Kafka or Redpanda partition leader dies, writes to its partitions wait until a new leader
is elected and clients learn about it: how long depends on election and session timeouts.

leader0 has no leader to replace. A producer whose node stops answering sends the same batch to
the next node. The retry is idempotent, because a batch is identified by its stream, writer,
epoch and first sequence number. Be fair about the numbers, though: in the public benchmark,
leader0's publish ack p99 over the failover run was **2.3 s**, from the seconds right after the
kill, while clients waited out their request timeout on the dead node (1.5 s by default) and
moved on. Nothing was lost or duplicated, and both subscribers got every message in order. See the
[benchmark repository](https://github.com/aperiodic-io/market-message-broker-benchmarks).

## Durability: what the ack means

This is where benchmarks usually cheat, so here it is plainly.

- **Kafka** acknowledges `acks=all` once every in-sync replica has the record. By default no
  replica has called fsync; Kafka relies on replication and the page cache.
- **Redpanda** fsyncs on a Raft majority before acknowledging, unless you turn on its write
  caching.
- **leader0** fsyncs on 2 of 3 nodes before acknowledging (`flush_delay_ms: 0`, the default). It also
  has a write-caching mode like Redpanda's (`flush_delay_ms` > 0): the ack comes once the batch is
  _written_ on 2 nodes, and the fsync follows within that many milliseconds.

:::caution[The public benchmark ran with write caching]
The [benchmark](https://github.com/aperiodic-io/market-message-broker-benchmarks) ran leader0
with fsync within 100 ms of the ack, the same trade-off as Redpanda's write caching and close to
Kafka's default. With the default `flush_delay_ms: 0`, expect higher latency. We'd rather tell you
than have you find out.
:::

## Duplicates

Market-data teams run two feed handlers so that one dropping out doesn't leave a hole. In Kafka
both copies land in the log, and every consumer needs its own stateful dedup, or a batch job
cleans up later. Kafka transactions don't help: they're about one producer's writes being atomic,
not two producers agreeing.

leader0 drops the second copy at the node, by the dedup id you give each event (an exchange trade
id, for example). The Rust and Go consumers also keep their own window as a second line of
defence across failovers. See [Deduplication](/concepts/dedup).

## When to stay on Kafka or Redpanda

- You need one total order across many producers on a partition.
- You rely on Kafka Connect, Kafka Streams, ksqlDB, Schema Registry or clients in many languages.
- You want a managed service today (Confluent, MSK, Redpanda Cloud).
- Your workload is general log aggregation, where none of the above hurts.

Plenty of teams run both: Kafka for the company's event bus, leader0 for the market-data path.

For Redpanda's licensing, memory use and Tiered Storage, see [leader0 vs Redpanda](/compare/redpanda).
