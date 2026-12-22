---
title: A Kafka alternative for market data
description: Which Kafka alternative fits which market-data need (Redpanda, Pulsar, NATS, Aeron, WarpStream or leader0), and what moving off Kafka costs.
---

Kafka handles market data well until one of four things starts to hurt: a hot symbol pinned to one
partition leader, writes stalling while a new leader is elected mid-burst, two feed handlers
doubling the log, or an ack that doesn't mean the data is on disk. If none of those hurts, stay on
Kafka. If one does, the right alternative depends on what you can't give up: the Kafka API,
microsecond latency, one total order, or a managed service. This page sorts the options by that,
including the cases where leader0 is the wrong answer.

## Which alternative for which need

| If you need                                                                | Look at                              | Comparison                                             |
| -------------------------------------------------------------------------- | ------------------------------------ | ------------------------------------------------------ |
| The Kafka API, with lower latency than Kafka in the benchmark              | Redpanda                             | [leader0 vs Redpanda](/compare/redpanda)               |
| The Kafka API at the lowest cost, with latency to spare                    | WarpStream or another diskless Kafka | [leader0 vs WarpStream](/compare/warpstream)           |
| A shared platform with tenants, queue subscriptions and geo-replication    | Apache Pulsar                        | [leader0 vs Pulsar](/compare/pulsar)                   |
| Fire-and-forget pub/sub, where a lost tick is acceptable                   | Core NATS                            | [leader0 vs NATS JetStream](/compare/nats)             |
| Microsecond messaging inside a host or a LAN, or one total order           | Aeron, Aeron Cluster                 | [leader0 vs Aeron](/compare/aeron)                     |
| A journal inside a JVM process on one machine                              | Chronicle Queue                      | [leader0 vs Chronicle Queue](/compare/chronicle-queue) |
| Durable capture of many streams, A/B feed handlers, no leader to fail over | leader0                              | [leader0 vs Kafka and Redpanda](/compare/kafka)        |

## Where Kafka hurts with market data

Failover and replication across nodes, compared here, are in leader0's [Enterprise edition](/editions). The
open-source edition runs on one node.

You choose a partition count up front, and producers send each write to the partition's leader,
so a symbol having a big day lands on one broker. Adding partitions later doesn't move existing
data and can change which partition a key hashes to. leader0 has no partitions: you make a
stream per symbol or per venue and channel, and each writer keeps its own ordered log.

A dead partition leader means an election before writes resume. leader0 has nothing to elect: the
client resends the same batch to another node, and the retry is stored once.

Two feed handlers on the same feed put two copies of each trade in a Kafka topic, because the
idempotent producer deduplicates by producer ID and sequence number, which covers one producer's
own retries. leader0 drops the second copy at the node
by a dedup id you set, such as the exchange's trade id.

Kafka's `acks=all` means every in-sync replica has the record. By default Kafka forces no fsync, and
its docs recommend relying on replication and the operating system's background flush. leader0's
default ack means two nodes in different failure domains have fsynced it. The details, and where
Kafka is the better choice, are on [leader0 vs Kafka and Redpanda](/compare/kafka).

## The numbers against Kafka

From the [market-data broker benchmark](https://github.com/aperiodic-io/market-message-broker-benchmarks):
one day of Binance USDⓈ-M futures data (50 symbols), three-node clusters on one host, Kafka with
replication factor 3, `min.insync.replicas=2` and `acks=all`.

| Run                                      | Apache Kafka  | leader0       |
| ---------------------------------------- | ------------- | ------------- |
| Real-time load, end-to-end p99           | 34.2 ms       | 9.75 ms       |
| Saturation, acknowledged msg/s (median)  | 1.03M         | 1.37M         |
| Broker CPU at the real-time rate (of 6)  | 4.58          | 2.78          |
| Peak broker memory (RSS), real-time load | 2.9 GiB       | 0.7 GiB       |
| Delivered                                | all, in order | all, in order |

leader0 on three nodes is the Enterprise edition. It ran with write caching (fsync within 100 ms of the ack), close to Kafka's default of no
fsync before the ack. With leader0's default, `flush_delay_ms: 0`, expect higher latency. In the
JSON sweep at the recorded rate, Kafka with `acks=leader` (weaker durability) reached 18.8 ms p99,
against leader0's 4.3 ms. It's one machine, not dedicated hosts.

## What moving off Kafka involves

| Kafka                               | leader0                                                                                      |
| ----------------------------------- | -------------------------------------------------------------------------------------------- |
| Topic with N partitions             | A stream per symbol, or per venue and channel. Streams are cheap and idle ones leave RAM     |
| Producer                            | A producer with a writer name unique to its process                                          |
| Message key for dedup or compaction | A dedup id per event; a [compacted stream](/concepts/compacted) for latest-value-per-key     |
| Consumer group spreading partitions | A group is a saved position. Run one consumer per group per stream, and split work by stream |
| Offset                              | A cursor, valid on every node                                                                |
| Kafka Connect sink to a lake        | Your own archiver, or the built-in Delta Lake or Iceberg export                              |
| Schema Registry                     | None. Payloads are bytes; keep your schema in your code                                      |
| Kafka clients in any language       | Rust, Go, Python, C, C++ and TypeScript SDKs                                                 |

leader0's nodes don't speak the Kafka protocol. The repository has an experimental listener, a
separate binary (`leader0-kafka`), that lets Kafka clients create topics, produce, fetch and run a
consumer group against leader0 streams. It's off by default, runs only if you start it, and isn't a
production path: it's one externally fenced listener per prefix over streams that must not be
trimmed, with no transactions, compaction or topic settings. It
[lists what it serves and refuses](https://github.com/aperiodic-io/leader0/blob/main/docs/KAFKA-COMPATIBILITY.md).

You don't have to move everything. Kafka can stay the company's event bus while feed handlers
write to leader0, and a small consumer forwards what a Kafka-based system downstream needs.

## Stay on Kafka when

- Consumers, connectors and stream jobs depend on Kafka Connect, Kafka Streams or other Kafka tooling.
- You need one total order across many producers on a partition.
- You need transactions across topics.
- You want a managed service.
- Your market data is low volume and none of the four problems above shows up.

## FAQ

### Is there a Kafka alternative without partitions?

Yes. In leader0 each writer has its own exactly ordered log inside a stream, and streams are cheap,
so you make one per symbol instead of sizing partitions. See
[Streams, writers and events](/concepts/streams).

### Which Kafka alternative has the lowest latency for market data?

For microseconds inside a host, a transport such as Aeron or a journal such as Chronicle Queue,
neither of which is a replicated broker. Among the replicated brokers in the public benchmark,
leader0 had the lowest real-time p99 (9.75 ms, with write caching), then Apache Iggy (12.3 ms),
Redpanda (19.5 ms) and Kafka (34.2 ms).

### Can I try leader0 next to Kafka?

Yes. The [quickstart](/quickstart) runs one leader0 node on your machine in about ten
minutes. Point a second feed handler at it and compare.

## Sources

- [Market-data broker benchmark](https://github.com/aperiodic-io/market-message-broker-benchmarks)
  and its [methodology](https://github.com/aperiodic-io/market-message-broker-benchmarks/blob/main/docs/METHODOLOGY.md).
- leader0, [README](https://github.com/aperiodic-io/leader0),
  [Kafka listener](https://github.com/aperiodic-io/leader0/blob/main/docs/KAFKA-COMPATIBILITY.md) and
  [Is leader0 a good fit?](/fit).
- Apache Kafka 4.0, [Design](https://kafka.apache.org/40/design/design/) (producers and partition
  leaders, the idempotent producer), [Basic operations](https://kafka.apache.org/40/operations/basic-kafka-operations/)
  (adding partitions) and [Topic-level configs](https://kafka.apache.org/40/configuration/topic-level-configs/)
  (`flush.messages`), fetched 16 December 2026.
- Claims about the other alternatives are sourced on their comparison pages.
