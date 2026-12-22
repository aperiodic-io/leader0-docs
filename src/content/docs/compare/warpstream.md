---
title: leader0 vs WarpStream and diskless Kafka
description: WarpStream's diskless Kafka on object storage vs leader0's local-disk replication with S3 tiering, on latency, durability, dedup and cost.
---

WarpStream is Kafka-compatible and diskless: stateless agents write straight to object storage, and
a control plane in WarpStream's cloud keeps the metadata. Its docs say it's tuned for throughput and
low cost at the expense of higher latency. leader0 writes to local disks on three nodes, acknowledges
after two fsyncs by default, and can tier history to S3 afterwards. For live market data, where subscribers want
ticks within milliseconds, leader0 fits. For high-volume logs where a slower path is fine and the
object-storage bill and inter-zone traffic are what you're optimising, WarpStream is the better
choice.

## Side by side

:::note[Which edition]
The leader0 column describes a three-node cluster, which is in the [Enterprise edition](/editions). The
open-source edition (Apache-2.0) runs on one node, with no replication or failover.
:::

|                           | WarpStream                                                                | leader0                                                              |
| ------------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Where data lands first    | Object storage; agents need no local disks                                | Local disks on a stream's three nodes                                |
| What a produce waits for  | The durable write to object storage, and a metadata commit                | fsync on 2 of 3 nodes (default), or a write on 2 with write caching  |
| Latency                   | Tuned for throughput and cost over latency; options to lower it cost more | Milliseconds; the ack waits for two disks                            |
| Leaders                   | Any agent can act as leader for any topic                                 | No leaders; any of a stream's nodes accepts a write                  |
| Control plane             | Runs in WarpStream's cloud; agents run in your VPC                        | Inside the nodes; nothing outside your network                       |
| Inter-zone traffic        | Avoided: data goes to object storage, not to other agents                 | Replication crosses failure domains by design                        |
| History                   | Everything is already in object storage                                   | Recent data on disk; tiered classes readable from S3; Parquet export |
| Protocol                  | Kafka; standard Kafka clients                                             | Its own; Rust, Go, Python, C, C++ and TypeScript clients             |
| Duplicates from A/B feeds | The Kafka protocol has no dedup across producers                          | Dropped at ingest by dedup id, within a window                       |

## Latency is the trade

Writing every batch to object storage is what keeps WarpStream's costs down, and it's also what
sets its latency. Agents buffer data in memory before they write a file, and a
produce returns once that write is durable. WarpStream's
[low-latency guide](https://docs.warpstream.com/warpstream/kafka/advanced-agent-deployment-options/low-latency-clusters)
lists ways to bring it down: a shorter client linger, a shorter agent batch timeout (which it warns
raises cloud costs), a higher control-plane tier, S3 Express One Zone, and lightning topics, which
commit to the control plane asynchronously and relax some consistency guarantees.

leader0 acknowledges once two nodes hold the batch, fsynced by default. In the public benchmark of a real-time
Binance futures feed it delivered at 9.75 ms p99, with write caching on (fsync within 100 ms of the
ack); see the [benchmark repository](https://github.com/aperiodic-io/market-message-broker-benchmarks).
WarpStream wasn't part of that benchmark.

## Durability

WarpStream's durability is the object store's: a batch is acknowledged after it's written there.
leader0's is its own: two nodes in different failure domains have fsynced the batch, the third copy
follows, and peers repair gaps. leader0 also copies every acknowledged batch to an object store if
you configure one, as an off-site archive an empty cluster can be restored from. See
[Backups and restore](/operate/backups#the-off-site-archive).

## Hot and cold in one system

The appeal of diskless Kafka for market data is cheap, long history. leader0 gets there from the
other side: a stream class marked `tier: true` keeps, say, a day on the nodes' disks and a year in S3,
and a read from further back than a node holds is served from the store by any node. Chosen streams
can also be exported to a Delta Lake or Iceberg table that DuckDB, Spark, Trino and DataFusion read
directly. See [Tiered streams and the object store](/operate/retention#tiered-streams-and-the-object-store).

## When to pick WarpStream

- You need the Kafka protocol and its clients.
- Your workload is high-volume and latency-tolerant: logs, telemetry, clickstreams, CDC.
- Inter-zone network charges are a large part of your current Kafka bill.
- You'd rather run stateless agents than manage disks, and a vendor-run control plane is acceptable.

## FAQ

### What is diskless Kafka?

A Kafka-compatible system whose brokers keep no data on local disks and write it to object storage
instead. WarpStream is one: its agents are stateless and talk only to object storage and its metadata
store.

### Can leader0 store everything in S3?

Not as the first place data lands. leader0 writes to local disks and acknowledges after two fsyncs by default.
A class with `tier: true` stays readable from the object store after it leaves the disks, and an
object store set in the config gets a copy of every acknowledged batch.

### Does WarpStream run fully self-hosted?

Its architecture page describes agents in your VPC and the control plane in WarpStream's cloud. leader0
has no external service: the nodes take their peers from their config, and an optional Raft control plane (`control: true`) runs inside them.

## Sources

Fetched 16 December 2026.

- WarpStream, [Architecture](https://docs.warpstream.com/warpstream/overview/architecture): stateless
  agents, object storage, metadata store and control plane, Kafka protocol, any agent as leader,
  inter-zone traffic.
- WarpStream, [Low Latency Clusters](https://docs.warpstream.com/warpstream/kafka/advanced-agent-deployment-options/low-latency-clusters):
  the latency trade-off, batch timeout, S3 Express One Zone, lightning topics.
- [Market-data broker benchmark](https://github.com/aperiodic-io/market-message-broker-benchmarks).
- leader0, [Retention and stream classes](/operate/retention) and
  [README](https://github.com/aperiodic-io/leader0).
