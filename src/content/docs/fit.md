---
title: Is leader0 a good fit?
description: When leader0 is the right broker, and when Kafka, Aeron, NATS or a plain database is the better choice.
---

leader0 does a few things very well and leaves some things out on purpose. Here's the honest
version, so you can decide in a couple of minutes.

## A good fit

- **You collect exchange or venue data and store it.** Feed handlers write ticks, book updates
  and trades; strategies, archivers and analytics read them live or replay them later.
- **You run redundant collectors.** Two (or more) feed handlers on the same feed, in different
  regions or on A and B lines, and you want one copy of each event in the log, not two. See
  [A/B feed handlers](/guides/redundant-collectors).
- **A dead node mustn't stall a burst.** This takes a cluster, which is in the [Enterprise edition](/editions). There's no leader election, so writes keep landing on the
  surviving nodes. Readers keep their place, because a cursor works on every node.
- **You have many streams.** One stream per symbol, venue or session is normal. Idle streams leave
  RAM and wait on disk until they're used again, and there are no partitions to size.
- **You want to run it yourself.** One binary, JSON config files, no ZooKeeper, no JVM. There's a
  container image, and [Run a cluster](/operate/cluster) covers systemd, and Kubernetes for clusters.

## Probably not a fit

- **You need one total order across many producers.** leader0 orders each writer's events
  exactly. Across writers there's no single order: a reader gets each writer in sequence, interleaved
  in the order the node it reads from stored them. If a single sequencer order across every
  producer is your requirement, use a consensus-ordered log (Kafka, Redpanda) or a sequencer
  ([Aeron Cluster](/compare/aeron)). See [Ordering](/concepts/ordering).
- **You need single-digit microsecond latency inside one box.** leader0 is a networked broker
  that waits for an fsync before an ack, on two nodes in a cluster. Its p99 is in milliseconds. For intra-host messaging, use
  shared memory or Aeron IPC, and put leader0 behind them for the durable record.
- **You depend on the Kafka ecosystem.** The nodes do not speak the Kafka protocol. A separate
  `leader0-kafka` listener lets Kafka clients produce, fetch and run a consumer group, but it's
  experimental, off by default and not a production path. There's no Kafka Connect, no Schema
  Registry, and no ksqlDB. Clients are Rust, Go, Python, TypeScript, C and C++.
- **You need transactions across streams.** There are none. Writes are idempotent per batch, and a
  compacted stream keeps the latest value per key, but nothing commits across streams atomically.
- **macOS or Windows servers.** The node runs on Linux only (the SDKs build anywhere).
- **You want a managed cloud service.** There isn't one. You run the nodes;
  [talk to us](https://aperiodic.io/contact) if you'd like help.

## Things to know before you start

- **The open-source edition runs on one node.** Replication, failover and live scaling are in the
  [Enterprise edition](/editions).
- **Deduplication is off by default.** Turn it on with `dedup_window_ms` on every node. See
  [Deduplication](/concepts/dedup).
- **Install from the release.** Linux binaries for x86_64 and aarch64 are on the GitHub release,
  or run the container image `ghcr.io/aperiodic-io/leader0`. The SDKs are on crates.io, the Go
  module proxy and PyPI; C and C++ come as source tarballs on the release, and the TypeScript
  client builds from the repository.
- **Upgrade nodes before clients.** A newer client may send requests an older node doesn't know.
  See [Upgrades and rollbacks](/operate/upgrades).
