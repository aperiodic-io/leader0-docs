---
title: What is leader0?
description: A durable message broker for market data with no leader to fail over. Here's what it does, who it's for and where to start.
---

leader0 is a message broker for market data. Your feed handlers append ticks, your strategies
and archivers read them, live or from years back, each event once.

It's written in Rust, and we built it at
[Aperiodic](https://aperiodic.io) for our own market-data pipelines. It's developed in the
[public repository](https://github.com/aperiodic-io/leader0), which takes pull requests.

The **open-source edition** (Apache-2.0) runs on one node. **Clustering is in the
[Enterprise edition](/editions)**: replication, failover, repair and live scaling across nodes.

## The short version

- **An ack means it's on disk.** The node fsyncs a batch before it acknowledges it. A cluster
  acknowledges once 2 of its 3 nodes hold it, each in a different failure domain (Enterprise).
- **Any node takes any write (Enterprise).** There is no partition leader. A client sends a batch to whichever
  node answers. That node writes it to its own disk and copies it to peers at the same time.
- **Duplicates are dropped at the front door.** Run two collectors on the same exchange feed and
  give each tick its exchange id. With a dedup window turned on, leader0 keeps one copy.
- **A reader's position survives a crash.** Commit it, crash, reconnect and carry on where you left
  off. On a cluster it works on every node.
- **No partitions.** Each writer has its own exactly ordered log, and streams are cheap, so a hot
  symbol never needs a repartition.

```text
 collector A ─┐                          ┌─► strategy
              ├─► leader0 ─► fsync ─► ack├─► archiver
 collector B ─┘   (dedup)                └─► backtest replay
```

## What else is in the box

- **Compacted streams** that keep the newest value of every key. See
  [Compacted streams](/concepts/compacted).
- **Stream delete and listing.** Delete a stream, and list stream names by prefix. See [Streams, writers and events](/concepts/streams).
- **Lots of streams.** A stream nobody uses leaves RAM for a summary on disk and comes back
  unchanged when it's used again.
- **Clusters that change while they run (Enterprise).** Add or remove nodes and streams move by themselves.
  See [Scaling](/operate/scaling).
- **Rolling upgrades (Enterprise).** A node of a new release serves next to nodes of the one before it, and
  refuses data formats it doesn't know instead of misreading them. See
  [Upgrades and rollbacks](/operate/upgrades).
- **Deployment.** One binary and a JSON config per node, or the container image
  `ghcr.io/aperiodic-io/leader0`. [Run a cluster](/operate/cluster) covers systemd, and Kubernetes
  for clusters.

## Who it's for

Engineers who run feed handlers, tick stores and the plumbing in between: at trading firms,
market makers and market-data vendors. If you run Kafka or Redpanda today and spend
your time on partition counts, rebalances, consumer-side dedup or failover pauses in the middle
of a burst, leader0 is built for you.

It is not a general-purpose replacement for every Kafka workload. See
[Is leader0 a good fit?](/fit) for the honest list.

## Where to go next

| You want to                                   | Read                                                                              |
| --------------------------------------------- | --------------------------------------------------------------------------------- |
| Run a node on your machine in ten minutes     | [Quickstart](/quickstart)                                                         |
| Know if it fits your system                   | [Is leader0 a good fit?](/fit)                                                    |
| Understand what an ack really promises        | [What an ack means](/concepts/durability)                                         |
| Run two feed handlers without double-counting | [A/B feed handlers](/guides/redundant-collectors)                                 |
| Build a tick-capture pipeline                 | [Capture and store exchange market data](/use-cases/capture-exchange-market-data) |
| Write code                                    | [Rust SDK](/guides/rust) or [Go SDK](/guides/go)                                  |
| See numbers against Kafka, Redpanda and NATS  | [Benchmarks](https://github.com/aperiodic-io/market-message-broker-benchmarks)    |
| See what's open source and what's Enterprise  | [Editions](/editions)                                                             |
| Run a cluster in production (Enterprise)      | [Run a cluster](/operate/cluster)                                                 |

:::tip[Using a coding agent?]
Point it at [`/llms.txt`](/llms.txt) (or `/llms-full.txt` for everything in one file). Every page
here also has a Markdown twin: add `.md` to its URL, or use the **Markdown** button at the top.
:::
