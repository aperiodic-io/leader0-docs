---
title: leader0 vs Redpanda for market data
description: Redpanda and leader0 compared on leaders, failover, durability, memory, licensing and tiered storage, with benchmark numbers and when Redpanda wins.
---

Redpanda serves the Kafka API from a thread-per-core engine, with a Raft leader per partition.
leader0 has no leaders and no partitions, and doesn't speak the Kafka protocol. For capturing exchange data with
redundant feed handlers, leader0 is the closer fit. If you need Kafka clients, Kafka tooling or a
managed service, Redpanda is. The general Kafka-family differences (partitions, duplicates, reader
positions) are on [leader0 vs Kafka and Redpanda](/compare/kafka); this page covers what's
specific to Redpanda.

## Side by side

|                           | Redpanda                                                                                                                                                                   | leader0                                                                    |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Write path                | Every partition is a Raft group with one elected leader                                                                                                                    | Any of a stream's nodes accepts the write                                  |
| On a dead leader          | Followers start an election after `election_timeout_ms` (1,500 ms by default) without a heartbeat                                                                          | No election. The client resends the same batch to another node             |
| What the ack means        | Production mode: fsynced on a majority of replicas. Write caching: received on a majority, fsync later                                                                     | Default: fsynced on 2 of 3 nodes. Write caching: written on 2, fsync later |
| Memory                    | Allocated up front, partitioned and pinned to cores                                                                                                                        | Budgets sized from the memory limit at startup; idle streams leave RAM     |
| Object storage            | Tiered Storage, an Enterprise feature                                                                                                                                      | Tiered streams, off-site archive and Parquet export, all Apache-2.0        |
| Licence                   | Redpanda Community Edition License; free up to 50 cores per organization; [no longer source-available from 26.3.1](https://www.redpanda.com/blog/r2-the-engine-of-engines) | Apache-2.0                                                                 |
| Protocol and clients      | Kafka API, so every Kafka client                                                                                                                                           | Its own protocol; Rust, Go, Python, C, C++ and TypeScript clients          |
| Duplicates from A/B feeds | Both copies stored (the idempotent producer covers one producer's retries)                                                                                                 | Dropped at ingest by dedup id, within a window                             |
| Managed service           | Redpanda Cloud                                                                                                                                                             | None; you run it                                                           |

## Failover

Redpanda's leaders send heartbeats every 150 ms, and a follower that hears nothing for
`election_timeout_ms` (1,500 ms by default) starts an election. Writes to that partition wait for
the new leader. This is sound Raft and gives a total order per partition.

leader0 skips the election because there's nothing to elect: each producer numbers its own batches,
so any node can store any batch, and a retry of the same bytes is stored once. The wait doesn't
disappear, though. In the public benchmark, leader0's publish ack p99 over the failover run was
2.3 s, from the seconds after the kill, while clients waited out their request timeout on the dead
node. Nothing acknowledged was lost. See [How a cluster works without a leader](/concepts/leaderless).

## Durability: the same trade-off, the same knob

Both systems fsync on a majority before the ack by default (Redpanda in production mode), and both
offer write caching, where the
ack comes once a majority has the write and the fsync follows within a flush interval. Redpanda turns
write caching on in development mode and off in production mode, and its docs say to enable it only
where some loss is acceptable if several brokers fail at once. leader0's equivalent is
`flush_delay_ms` above 0. See [What an ack means](/concepts/durability).

That makes the benchmark below a fair pairing: Redpanda ran with `write_caching_default=true`, and
leader0 with fsync within 100 ms of the ack.

## In the benchmark

One day of Binance USDⓈ-M futures data (50 symbols: trades, book tickers and depth updates), three
nodes per system on one host, from the
[market-data broker benchmark](https://github.com/aperiodic-io/market-message-broker-benchmarks):

| Run                                      | Redpanda      | leader0       |
| ---------------------------------------- | ------------- | ------------- |
| Real-time load, end-to-end p99           | 19.5 ms       | 9.75 ms       |
| Real-time load, publish ack p99          | 20.5 ms       | 11.2 ms       |
| Compact binary at 10× the load, p99      | 21.3 ms       | 6.1 ms        |
| Saturation, acknowledged msg/s (median)  | 926k          | 1.37M         |
| Peak broker memory (RSS), real-time load | 5.5 GiB       | 0.7 GiB       |
| Broker CPU, real-time load (cores of 6)  | 2.97          | 2.78          |
| Delivered                                | all, in order | all, in order |

Read it with the caveats the benchmark states: Redpanda was measured on 6 to 8 December 2026 with
the previous harness, its client went over the CPU budget at saturation, and its memory figure is
high because it reserves memory up front, whatever the load. It's one machine, not a set of
dedicated hosts.

## When to pick Redpanda

- Your consumers, connectors or stream processors speak Kafka, and you want to keep them.
- You need one total order across many producers on a partition.
- You want a managed service, or a vendor's support contract, today.
- You want Kafka-compatible tooling around the broker: Redpanda Console, Redpanda Connect.
- Your cluster fits in the Community Edition's 50 cores and you don't need Tiered Storage, or you
  were going to buy Enterprise anyway.

## FAQ

### Is leader0 Kafka-compatible like Redpanda?

No. leader0 has its own wire protocol and SDKs. The repository includes an experimental Kafka
listener for evaluation, off by default and not a production path; see
[what it serves and refuses](https://github.com/aperiodic-io/leader0/blob/v0.9.0/docs/KAFKA-COMPATIBILITY.md).

### Does leader0 have Redpanda's write caching?

Yes, under another name: set `flush_delay_ms` above 0, and the ack comes once 2 nodes have written
the batch, with the fsync at most that many milliseconds later. The default, 0, fsyncs before the ack.

### Can I keep history in S3 with both?

Yes. Redpanda's Tiered Storage needs an Enterprise licence. leader0's tiered streams, off-site
archive and Delta Lake export are part of the Apache-2.0 code; see
[Tiered streams and the object store](/operate/retention#tiered-streams-and-the-object-store).

## Sources

Fetched 16 December 2026.

- Redpanda, [How Redpanda Works](https://docs.redpanda.com/current/get-started/architecture/):
  thread-per-core, upfront memory, Raft per partition, heartbeats and election timeout, Tiered Storage.
- Redpanda, [Manage Topics: Configure write caching](https://docs.redpanda.com/current/develop/manage-topics/config-topics/):
  what `acks=all` means with and without write caching.
- Redpanda, [Licenses and Enterprise Features](https://docs.redpanda.com/current/get-started/licensing/overview/):
  the 50-core limit, Enterprise features, Redpanda Cloud.
- [Market-data broker benchmark](https://github.com/aperiodic-io/market-message-broker-benchmarks)
  and its [methodology](https://github.com/aperiodic-io/market-message-broker-benchmarks/blob/main/docs/METHODOLOGY.md).
- leader0, [README](https://github.com/aperiodic-io/leader0) and [Guarantees and limits](/reference/guarantees).
