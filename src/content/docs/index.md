---
title: What is leader0?
description: A durable message broker with no leader to fail over, run on your own servers. For AI agent sessions and for market data.
---

leader0 is a durable message broker that you run on your own servers. It has no leader to fail
over. It's written in Rust and open source (Apache-2.0).

- **AI agents:** each session gets its own stream. Your agent appends every step, your UI follows
  it live, and a restarted worker reads it to find where it was. See
  [One stream per agent session](/use-cases/agent-sessions).
- **Market data:** feed handlers append ticks, and strategies and archivers read them. See
  [Capture and store exchange market data](/use-cases/capture-exchange-market-data).

[Run the quickstart](/quickstart): one node, Python, nothing to build.

## How it works

- **Any node takes any write.** There is no partition leader. A client sends a batch to whichever
  node answers.
- **An ack means it's on disk twice.** By default an append is acknowledged once 2 of its 3 nodes
  hold it, each in a different failure domain.
- **Retries can be dropped.** Give each event an id and set a dedup window, and leader0 keeps one
  copy.
- **A reader's position works on every node.** Commit it, crash, reconnect to another node and
  carry on.
- **No partitions.** Streams are cheap, so a session or a symbol can have its own. Each writer's
  events stay in exact order.

leader0 also has [compacted streams](/concepts/compacted), stream delete and listing,
[adding and removing nodes while running](/operate/scaling),
[rolling upgrades](/operate/upgrades) and [export to Parquet](/operate/retention). It ships as a
binary and as the image `ghcr.io/aperiodic-io/leader0`, and [Run a cluster](/operate/cluster)
covers Kubernetes and systemd.

It doesn't replace every Kafka workload. See [Is leader0 a good fit?](/fit).

These docs cover leader0's broker. [leader0.com](https://leader0.com) also has Logs, Router and
Sandbox.

## Where to go next

| You want to                                   | Read                                                                           |
| --------------------------------------------- | ------------------------------------------------------------------------------ |
| Try it                                        | [Quickstart](/quickstart)                                                      |
| Record agent sessions                         | [One stream per agent session](/use-cases/agent-sessions)                      |
| Run two feed handlers without double-counting | [A/B feed handlers](/guides/redundant-collectors)                              |
| Understand what an ack promises               | [What an ack means](/concepts/durability)                                      |
| Write code                                    | [Python](/guides/python), [Rust](/guides/rust) or [Go](/guides/go)             |
| See numbers against Kafka, Redpanda and NATS  | [Benchmarks](https://github.com/aperiodic-io/market-message-broker-benchmarks) |
| Put it in production                          | [Run a cluster](/operate/cluster)                                              |

:::tip[Using a coding agent?]
Point it at [`/llms.txt`](/llms.txt) (or `/llms-full.txt` for everything in one file). Every page
here also has a Markdown twin: add `.md` to its URL, or use the **Markdown** button at the top.
:::
