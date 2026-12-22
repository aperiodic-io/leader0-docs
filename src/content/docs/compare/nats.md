---
title: leader0 vs NATS JetStream
description: NATS JetStream also deduplicates by message id. Here's how it differs from leader0 for market data.
sidebar:
  order: 2
---

NATS is a great messaging system, and JetStream is the only other popular broker with built-in
deduplication by message id. That makes it the natural comparison for redundant feed handlers.

## What's similar

- Both drop a duplicate by an id you set: `Nats-Msg-Id` in JetStream, the dedup id in leader0. Both
  do it within a time window.
- Both are single binaries that are easy to run.

## What's different

:::note[Which edition]
The leader0 column describes a three-node cluster, which is in the [Enterprise edition](/editions). The
open-source edition (Apache-2.0) runs on one node, with no replication or failover.
:::

|                               | NATS JetStream                                                                                                     | leader0                                |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------- |
| Write path                    | Each stream has a Raft leader                                                                                      | Any node takes any write               |
| Durability by default         | Acks before fsync. By default it fsyncs every two minutes ([Jepsen, 2025](https://jepsen.io/analyses/nats-2.12.1)) | fsync on 2 of 3 nodes before the ack   |
| Streams                       | A stream is a Raft group. Thousands of streams means thousands of Raft groups                                      | A stream is cheap. Idle ones leave RAM |
| Reader position               | A consumer on the stream's leader                                                                                  | A cursor valid on every node           |
| Core (non-persistent) pub/sub | Yes, and very fast                                                                                                 | No. Every event is stored              |

## In the benchmark

On a modelled futures market-data feed (50 symbols: trades, best bid/offer and depth
updates; see the [benchmark repository](https://github.com/aperiodic-io/market-message-broker-benchmarks)):

- **Real-time load:** JetStream fell minutes behind during the spike, and with a 128 MiB stream cap
  lost 4.1M messages to retention before subscribers read them. leader0 delivered everything in order
  at 9.75 ms p99.
- **Two feed handlers, one copy:** JetStream kept 37k unique msg/s and left up to 3.9M acknowledged
  events unread. leader0 kept 795k unique msg/s, each event once.
- **Core NATS** (no persistence) was the fastest system at 1–2× load, at 1.5–2.2 ms p99. If you don't
  need a stored copy, that's a real option.

## When to pick NATS

- You need request/reply, fan-out pub/sub and a service mesh more than a durable log.
- You want clients in a dozen languages, leaf nodes and edge deployments today.
- Fire-and-forget market data, where a lost tick is fine and the lowest latency matters most: Core
  NATS is excellent at it.
