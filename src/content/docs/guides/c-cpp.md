---
title: C and C++ SDKs
description: Build libleader0-client from the release tarball, write with a producer and read with a consumer from C11 or C++17.
sidebar:
  order: 5
---

This guide covers the C and C++ clients. The C client (`libleader0-client`) is a C11 library that
speaks the nodes' native protocol directly, with no Rust toolchain and no FFI. The C++ client
(`libleader0-client++`) is C++17 types over it: RAII handles, `std::string` and `std::vector`,
and errors as exceptions. The rules on the [Rust](/guides/rust) and [Go](/guides/go) pages (dedup
ids, writer names, batches) apply here too.

## Install

Each release has two source tarballs on its
[GitHub release](https://github.com/aperiodic-io/leader0/releases), checked by its `SHA256SUMS`:
`leader0-client-c-<version>.tar.gz` and `leader0-client-cpp-<version>.tar.gz` (which holds the C
client too). Build and install with CMake:

```sh
tar xzf leader0-client-cpp-0.9.0.tar.gz
cmake -S leader0-client-cpp-0.9.0/cpp -B build && cmake --build build && cmake --install build
```

For C alone, use `leader0-client-c-0.9.0.tar.gz` and `cmake -S leader0-client-c-0.9.0 -B build`.
It needs libc and POSIX sockets. TLS (OpenSSL) and zstd batches
(libzstd) are optional: the build takes them when it finds them. `-DLEADER0_TLS=ON` or
`-DLEADER0_ZSTD=ON` makes the build fail without them, and `OFF` leaves them out (a `tls://` node
is then `L0_UNSUPPORTED`, and zstd batches can't be read).

The library, its pkg-config module and its CMake package are named `leader0-client` (the C++
ones `leader0-client++`). The installed library is static, so ask pkg-config for its private
libraries too:

```sh
cc app.c $(pkg-config --cflags --libs --static leader0-client)       # #include <leader0.h>
c++ -std=c++17 app.cpp $(pkg-config --cflags --libs --static leader0-client++)  # #include <leader0.hpp>
```

## C++

```cpp
#include <leader0.hpp>

leader0::Client client({"tcp://node-0:7000", "tcp://node-1:7000", "tcp://node-2:7000"}, token);

// Write: a stream, a writer name, then (time in microseconds, dedup id, payload)
auto producer = client.producer("nasdaq.aapl.trades", "collector-a");
producer.send(time_us, "trade-1", payload);
producer.flush(); // sends a batch, doesn't wait for its ack
producer.sync();  // waits until every batch is durable on 2 nodes

// Read: a consumer group starts at its last commit, or at the beginning the first time
auto consumer = client.consumer("nasdaq.aapl.trades", "archiver", leader0::Start::CommittedOrBeginning);
for (auto events = consumer.poll(); !events.empty(); events = consumer.poll())
    for (const auto &e : events) handle(e.payload);
consumer.commit(); // after you've made what you read durable
```

- `send` only buffers, and **`sync` waits for the batches already flushed, so call `flush`
  first.** A producer keeps up to 128 batches (8 MiB) in flight and tells you their outcomes oldest
  first, through `flush` and `sync`.
- A refused batch (`L0_REFUSED` from a flush or sync) is told once, with every later batch of its
  epoch still in flight, and the producer goes on in a new epoch from 0: what you send after is
  acknowledged there.
- Every failure throws `leader0::Error`. `code()` is the C status, and `refused()` and
  `outcome_unknown()` are the classes on [Handling failed appends](/guides/append-failures).
- `Tail::next` is a live feed of one stream from a cursor, and returns nothing when its wait times
  out. `Follow` and `Owner` are there too. A client is one thread's.

## C

```c
#include <leader0.h>

const char *nodes[] = {"tcp://node-0:7000", "tcp://node-1:7000", "tcp://node-2:7000"};
l0_client *c;
l0_connect(nodes, 3, token, NULL, &c);

l0_producer *p;
l0_producer_new(c, "nasdaq.aapl.trades", "collector-a", &p);
l0_producer_send(p, time_us, "trade-1", 7, payload, payload_len); // dedup id and its length
l0_producer_flush(p);
if (l0_producer_sync(p) != L0_OK) fprintf(stderr, "%s\n", l0_errmsg(c));

l0_consumer *r;
l0_events ev = {0};
l0_consumer_open(c, "nasdaq.aapl.trades", "archiver", L0_START_COMMITTED_OR_BEGINNING, 0, &r);
while (l0_consumer_poll(r, 1 << 20, &ev) == L0_OK && ev.n)
    for (size_t i = 0; i < ev.n; i++) handle(&ev.ev[i]);
l0_consumer_commit(r);
```

Calls return an `l0_status`: `L0_OK`, or for example `L0_REFUSED`, `L0_OUTCOME_UNKNOWN`, `L0_IO`
and `L0_UNSUPPORTED`, and `l0_errmsg(c)` says why. `leader0.h` documents every call, and the
repository's `clients/c/examples` holds `produce.c` and `consume.c` as whole programs.

## Limits

- No consumer dedup window: a consumer delivers what the log holds. If two collectors write the
  same trades, the nodes drop the copies at ingest, but a copy that got in during a failover is
  delivered twice. Make what reads it idempotent on the dedup id. See
  [Deduplication](/concepts/dedup).
- A producer doesn't join flushes into larger batches while acks are out, and doesn't write LZ4
  batches (it reads them).
- Client and nodes are tested together at one commit. Upgrade nodes before clients. See
  [Upgrades](/operate/upgrades).
