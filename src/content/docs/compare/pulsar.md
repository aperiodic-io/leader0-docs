---
title: leader0 vs Apache Pulsar for market data
description: Apache Pulsar vs leader0 on architecture, deduplication, subscriptions and footprint, with benchmark results and when Pulsar is the better pick.
---

Pulsar separates serving from storage: brokers own topics and BookKeeper stores them, with a
metadata store beside both. leader0 is one binary per node that stores and serves, and any of a
stream's nodes accepts a write. For a market-data path with redundant feed handlers and a small
cluster, leader0 has fewer moving parts and drops duplicates across producers. For a shared,
multi-tenant messaging platform with queue-style subscriptions and geo-replication, Pulsar is the
better choice.

## Side by side

:::note[Which edition]
The leader0 column describes a three-node cluster, which is in the [Enterprise edition](/editions). The
open-source edition (Apache-2.0) runs on one node, with no replication or failover.
:::

|                    | Apache Pulsar                                                                                     | leader0                                                                                       |
| ------------------ | ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Processes          | Brokers, BookKeeper bookies, a metadata store (Oxia, ZooKeeper or another backend)                | One node binary; an optional Raft control plane inside it (off by default), off the data path |
| Who serves a topic | One broker at a time; a request to another broker is redirected                                   | Any of the stream's three nodes                                                               |
| Storage            | BookKeeper ledgers, each with a single writer, replicated across bookies                          | Each node's own segment log; the ack waits for 2 of 3 fsyncs by default                       |
| Deduplication      | By producer and sequence ID; only one producer with a given name may publish to a topic at a time | By a dedup id you set per event, across any number of producers                               |
| Subscriptions      | Exclusive, shared, failover and key_shared                                                        | A group is a saved position; two consumers in one group both read everything                  |
| Retention default  | Acknowledged messages are deleted unless retention is set                                         | Reading deletes nothing; a byte or age limit drops events                                     |
| Multi-tenancy      | Tenants and namespaces built in                                                                   | Tokens scoped to stream prefixes; tenants in the control plane                                |
| Geo-replication    | Built in                                                                                          | No replication between clusters                                                               |
| Object storage     | Tiered storage offloads older backlog to S3, GCS and others                                       | Tiered streams, off-site archive, Delta Lake or Iceberg export                                |

## Deduplication with two feed handlers

Pulsar's deduplication tracks sequence IDs per producer: a sequence ID is unique within a producer
of a topic, and the broker lets only one producer with a given name publish to a topic at a time.
That covers one producer's retries. Two feed handlers on the same exchange feed are two
producers, so a trade they both publish is two messages with two sequence IDs.

leader0 deduplicates by an id you put on each event, such as the exchange's trade id, whichever
writer sent it. The first copy to reach a node within the window is kept, the second dropped. See
[Run A/B feed handlers without duplicates](/guides/redundant-collectors).

## Moving parts

Pulsar's split is a real advantage at scale: since messages live in BookKeeper, brokers don't copy
messages between themselves when topics move from one broker to another, and you can add serving or
storage capacity separately. The cost is three kinds of process to deploy, size and monitor.

leader0 puts storage and serving on the same node and scales by adding nodes, after which streams
move to them. See [Add, remove and replace nodes](/operate/scaling).

## In the benchmark

In the [market-data broker benchmark](https://github.com/aperiodic-io/market-message-broker-benchmarks)
(one day of Binance USDⓈ-M futures data, 50 symbols), Pulsar fell far behind:

| Run                               | Apache Pulsar                                                            | leader0       |
| --------------------------------- | ------------------------------------------------------------------------ | ------------- |
| Real-time load, delivery          | 6,475,516 messages missing; 9,857,766 publishes failed; 2,319 duplicates | all, in order |
| Real-time load, broker CPU (of 6) | 5.74                                                                     | 2.78          |
| Saturation, acknowledged msg/s    | 40k                                                                      | 1.37M         |

Be careful with these. The benchmark gives every system the same six cores. Pulsar ran seven JVMs
on them and used its whole CPU allocation at the recorded rate. Its client
ran out of memory buffer, which is where the failed publishes came from. Bookies ran with
`journalSyncData=false`. Read this as Pulsar on a footprint that's small for it, not as its ceiling
on hardware sized for it. Pulsar was measured on 6 to 8 December 2026 with the previous harness.

## When to pick Pulsar

- Many teams share one messaging platform, and you want tenants, namespaces and per-namespace
  policies built in.
- You need queue semantics: shared or key_shared subscriptions that spread one topic's messages
  across consumers, or delayed delivery.
- You need geo-replication between data centres as a feature of the broker.
- You want to scale serving and storage independently on a large cluster.
- Your clients are in languages leader0 has no SDK for.

## FAQ

### Does Pulsar deduplicate messages from two producers?

Its docs describe deduplication by sequence ID within a producer, and only one producer with a given
name can publish to a topic at a time. Two independent feed handlers are two producers, so both
copies are stored. leader0's dedup id works across producers.

### Does leader0 have shared subscriptions?

No. A leader0 group is a position, not a work queue: there are no partitions to hand out, so two
consumers in one group both read every event. Split work by stream instead. See
[Reading](/concepts/reading).

### Does leader0 need ZooKeeper or BookKeeper?

No. Each node is one binary with a JSON config, and the node list is in that config. An optional Raft
control plane inside the nodes (`control: true`, off by default) agrees on changes such as replacing
a node, off the data path. See [How a cluster works without a leader](/concepts/leaderless).

## Sources

Fetched 16 December 2026.

- Apache Pulsar, [Architecture Overview](https://pulsar.apache.org/docs/next/concepts-architecture-overview/):
  brokers, bookies, metadata store, one broker per topic, ledgers.
- Apache Pulsar, [Messaging](https://pulsar.apache.org/docs/next/concepts-messaging/): subscription
  types, retention, deduplication, sequence IDs, producer names, delayed delivery.
- Apache Pulsar, [Broker load balancing](https://pulsar.apache.org/docs/next/concepts-broker-load-balancing-overview/):
  no message copies between brokers when topics move.
- Apache Pulsar, [Multi Tenancy](https://pulsar.apache.org/docs/next/concepts-multi-tenancy/),
  [Geo Replication](https://pulsar.apache.org/docs/next/concepts-replication/) and
  [Tiered storage](https://pulsar.apache.org/docs/next/tiered-storage-overview/).
- [Market-data broker benchmark](https://github.com/aperiodic-io/market-message-broker-benchmarks)
  and its [methodology](https://github.com/aperiodic-io/market-message-broker-benchmarks/blob/main/docs/METHODOLOGY.md).
