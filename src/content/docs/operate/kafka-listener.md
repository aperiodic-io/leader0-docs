---
title: Kafka listener
description: The experimental, off-by-default leader0-kafka listener that lets a Kafka client produce, fetch and run a consumer group over leader0 streams. What it serves, what it refuses, its limits and its metrics.
sidebar:
  order: 8
---

`leader0-kafka` speaks enough of the Kafka wire protocol for a Kafka client to create topics,
produce, fetch, commit offsets and run a classic consumer group against leader0.

:::caution
It is **experimental** and **off by default**. It is a binary of its own that runs only if you
start it, and nothing in the nodes changes when you do. It is not a production path: its scope is
**one externally fenced listener per prefix, with untrimmed streams**. Read
[the limits](#operating-limits) before you point a client at it.
:::

The full compatibility document, with every refusal and the formats it stores, is
[KAFKA-COMPATIBILITY.md](https://github.com/aperiodic-io/leader0/blob/main/docs/KAFKA-COMPATIBILITY.md)
in the repository. This page is the operator's summary.

## Run it

The release tarballs and the container image don't include it. Build it from source and start it
beside the nodes, where it's a client of theirs:

```sh
cargo build --release -p leader0-kafka
./target/release/leader0-kafka kafka.json
```

```json
{
  "listen": "127.0.0.1:9092",
  "listen_metrics": "127.0.0.1:9093",
  "nodes": [
    "tcp://127.0.0.1:7000",
    "tcp://127.0.0.1:7001",
    "tcp://127.0.0.1:7002"
  ],
  "node_token": "<a token of the nodes' that reaches the prefix>",
  "token": "<the password Kafka clients sign in with>",
  "prefix": "feeds/"
}
```

A Kafka client signs in with SASL/PLAIN: any username, and the config's `token` as the password.
Partition `p` of topic `t` is the [owned stream](https://github.com/aperiodic-io/leader0/blob/main/spec/OWNED.md)
`{prefix}kafka/{t}/{p}`, so with the config above `orders` partition 0 is `feeds/kafka/orders/0`.

| Key                | Default  | What it does                                                                                                    |
| ------------------ | -------- | --------------------------------------------------------------------------------------------------------------- |
| `listen`           | required | Where Kafka clients connect.                                                                                    |
| `nodes`            | required | Every node, as `tcp://host:port`.                                                                               |
| `node_token`       | required | What the listener presents to the nodes: a token that reaches `prefix`.                                         |
| `token`            | required | The password clients sign in with. It must differ from `node_token`.                                            |
| `prefix`           | required | The streams' prefix. It must end in `/` or `.`, so that it can't reach other prefixes' streams.                 |
| `advertised_addr`  | `listen` | The `host:port` that `Metadata` and `FindCoordinator` tell clients to use: a load balancer's or a DNS name.     |
| `listen_metrics`   | none     | Where to serve `GET /metrics`. Without it the listener serves no metrics.                                       |
| `tls`              | none     | `cert` and `key`. The listener then speaks TLS alone. Without it, it speaks plain text.                         |
| `inflight_bytes`   | 256 MiB  | Bytes of requests held at once. A request over it closes its connection.                                        |
| `rpc_timeout_ms`   | `1500`   | How long the listener waits for a node's answer.                                                                |
| `max_conns`        | `1024`   | Connections served at once; past it a connection waits to be accepted.                                          |
| `body_timeout_ms`  | `30000`  | How long a connection that hasn't signed in, or is part way through a request, has for its next bytes.          |
| `write_timeout_ms` | `30000`  | How long the listener waits for a client to take any of an answer before it drops the connection.               |
| `open_streams`     | `10000`  | Idle partition claims it keeps. Past it the one idle longest goes, and its next request takes the stream again. |

Unknown keys are refused. Use TLS anywhere but loopback: the password crosses the network as it
is. Stop it with SIGTERM or Ctrl-C.

## What it serves

| API                              | Versions                    |
| -------------------------------- | --------------------------- |
| Produce                          | 3-9                         |
| Fetch                            | 4-12                        |
| ListOffsets                      | 1-6                         |
| Metadata                         | 0-12                        |
| OffsetCommit                     | 2-7                         |
| OffsetFetch                      | 1-5                         |
| FindCoordinator                  | 0-2                         |
| JoinGroup                        | 0-3                         |
| Heartbeat, LeaveGroup, SyncGroup | 0-2                         |
| SaslHandshake                    | 1                           |
| SaslAuthenticate                 | 0-2                         |
| ApiVersions                      | 0-3                         |
| CreateTopics                     | 0-6                         |
| DeleteTopics                     | 0-5, always refused (below) |
| InitProducerId                   | 0-2                         |

These are the versions librdkafka 2.x, the Java client 3.x and 4.x and franz-go pick from. A
request of any other API or version closes its connection. Before a client signs in, the listener
serves ApiVersions and SASL alone.

- Acks 1 and all wait for the same owned append, which a majority of the stream's nodes holds.
  Acks 0 answers nothing, and the connection waits for the append.
- gzip, snappy, lz4 and zstd are read. A partition's record set over 4 MiB, on the wire or
  decompressed, is refused with `MESSAGE_TOO_LARGE`. Fetch answers uncompressed batches.
- A request over 100 MiB (Kafka's `socket.request.max.bytes`), or over `inflight_bytes` if that is
  less, closes its connection before its body is read, and so does one over 512 KiB from a
  client that hasn't signed in. A Produce of 16 partitions of 1 MiB is over 8 MiB, which was the
  limit before; it is stored now. A request's body has `body_timeout_ms` to arrive, and a second
  more for each MiB of it.
- A Fetch answers at most 8 MiB in all, whatever its `max_bytes`, and one that names more than
  10,000 partitions closes its connection. A partition's `max_bytes` of 8 MiB or more reads a
  backlog now, in as many Fetches as it takes; it used to answer `KAFKA_STORAGE_ERROR` on every
  try.
- A connection's Produce requests are read ahead, up to 16, served together and answered in the
  order they came. Any other request waits for the Produces before it. A partition has one append
  in flight at a time: the batches that reach it meanwhile are stored as one append, in the
  order they came, and each is answered once that append is held by a majority of the stream's
  nodes.
- A consumer group is a classic dynamic group: a session of 1 to 300 seconds, the leader's
  assignment. Per prefix at most 256 groups, 128 members a group, 16 protocols a member.
  Membership is in memory, so after a restart every consumer rejoins; committed offsets survive.
- Idempotent producers work with producer epoch 0 only. A byte-identical retry within a
  producer's last five batches on a partition gets its original offset.

## What it refuses

Every refusal is explicit: a setting a client relies on is never silently ignored.

| Request                                                                  | Answer                         |
| ------------------------------------------------------------------------ | ------------------------------ |
| CreateTopics with topic settings (`retention.ms`, `min.insync.replicas`) | `INVALID_CONFIG`               |
| CreateTopics with a replica assignment                                   | `INVALID_REPLICA_ASSIGNMENT`   |
| CreateTopics with a replication factor other than 1 (or -1)              | `INVALID_REPLICATION_FACTOR`   |
| CreateTopics of 0 or over 1024 partitions                                | `INVALID_PARTITIONS`           |
| DeleteTopics                                                             | `TOPIC_DELETION_DISABLED`      |
| Transactions: a transactional id, transactional Produce, a control batch | `UNSUPPORTED_VERSION`          |
| An idempotent batch of an epoch other than 0                             | `INVALID_PRODUCER_EPOCH`       |
| An idempotent batch of a producer id the prefix never gave               | `UNKNOWN_PRODUCER_ID`          |
| A compression codec number Kafka doesn't have                            | `UNSUPPORTED_COMPRESSION_TYPE` |

Also not supported: log compaction, static group membership, the new consumer group protocol
(KIP-848), automatic topic creation, topic configuration and its read-back, fetch sessions, and
`ListOffsets` by largest timestamp. `acks=all` waits for a majority of the stream's nodes, not
for every in-sync replica: there is one virtual broker, with no leader election and no replica
placement.

## Operating limits

- **Run exactly one listener per prefix.** Two listeners on one prefix fence each other's owners
  at every append, so no acknowledged record is lost or numbered twice, but neither sees the
  other's topic catalog, groups or producer ids. To replace one, stop the old process and make
  sure it can't reconnect (a network partition needs external fencing), then start the new one
  with the same prefix, token and advertised address.
- **Keep the streams untrimmed.** Earliest is offset 0, and the log start offset is 0. The
  partition streams and the listener's internal streams under `{prefix}kafka/` (`__metadata`,
  `__consumer_offsets` and `__producer_ids`) must never be retained away, deleted or
  compacted: restrict native writes to the prefix's `kafka/` streams and give them no
  `retention_ms` or `retention_bytes` (see [Retention](/operate/retention)).
- **Cold starts read whole logs.** A prefix's first request after a start reads back its catalog
  and committed offsets whole, a partition's first idempotent write reads its producer history,
  and a timestamp `ListOffsets` scans the partition from 0. Measured on small logs only.
- **Frequent eviction shows in tail latency.** Past `open_streams`, a partition put out is taken
  over again by its next request.
- **Validation is thin.** The measurements are of one node on loopback. The fault scenarios (a
  node down, a coordinator restarted, the listener killed) run on three nodes, but no load,
  partition or long fault run has. The checks used librdkafka through confluent-kafka-python,
  not Java, Connect or Streams.

## Metrics

With `listen_metrics` set, `GET /metrics` serves Prometheus text on that address. It answers any
request on that port the same way, with no token and no TLS: bind it to an address only your
scraper can reach.

| Metric                                                                 | Type    | What it counts                                                                                |
| ---------------------------------------------------------------------- | ------- | --------------------------------------------------------------------------------------------- |
| `leader0_kafka_connections`                                            | gauge   | Connections open now.                                                                         |
| `leader0_kafka_connections_total`                                      | counter | Connections accepted.                                                                         |
| `leader0_kafka_requests_total{kind}`                                   | counter | Requests by API (`produce`, `fetch`, `metadata`, ..., `other` for an API it doesn't know).    |
| `leader0_kafka_errors_total{kind,outcome}`                             | counter | Error codes answered, by API and code (`corrupt_message`, `sasl_authentication_failed`, ...). |
| `leader0_kafka_received_bytes_total`, `leader0_kafka_sent_bytes_total` | counter | Request bytes read and answer bytes written, length fields included.                          |
| `leader0_kafka_closed_total{outcome}`                                  | counter | Connections the listener closed, by why (below).                                              |

`closed_total` outcomes: `unauthenticated` (a request before signing in, or a token no longer
taken), `auth_failed`, `unsupported` (an API or version it doesn't serve), `malformed`,
`oversized` (a length over the limit: 100 MiB, or 512 KiB before sign-in), `overloaded` (no room in `inflight_bytes` within
`body_timeout_ms`), `slow_request` (a body not sent within it) and `idle_unauthenticated`. A rise
in `unsupported` is a client that needs what the listener doesn't serve: its log names the
client, the API and the version.

The listener logs to stderr. `RUST_LOG` sets the level; with it unset, only errors are logged. It's a client of the nodes, so the
nodes' own [metrics](/operate/monitoring) show its appends like any other client's.
