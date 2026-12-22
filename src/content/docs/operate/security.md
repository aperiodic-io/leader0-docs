---
title: TLS and tokens
description: Authenticate clients and peers with tokens, scope tokens to stream prefixes, turn on TLS, rotate certificates, and require an encrypted disk.
sidebar:
  order: 4
---

leader0 has two security controls: **tokens** say who is asking, and **TLS** keeps tokens and
events off the wire in the clear. Both are static config in each node's file. This page covers
both, plus the encrypted-volume check.

## Tokens

A node knows three kinds of token:

| Key          | Who holds it                               | What it can do                                                                                |
| ------------ | ------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `token`      | You, your admin tools, trusted services    | Everything a client can do, on every stream. Peers present it too unless `peer_token` is set. |
| `peer_token` | The other nodes                            | Replicate and repair. Set it whenever you hand out scoped tokens.                             |
| `tokens`     | A team, a collector, a downstream consumer | Read, write or both, only on streams under its prefixes.                                      |

`init` writes a random 32-hex-character `token` into every config and into `cluster.json`.
For your own tokens, `openssl rand -hex 32` does the job.

A node compares a presented token against every configured one without stopping early, so a
miss takes as long as a hit.

### Scoped tokens

```json
{
  "token": "<cluster token>",
  "peer_token": "<peers-only token>",
  "tokens": [
    { "token": "<collector token>", "prefixes": ["nasdaq/"], "read": false },
    {
      "token": "<archiver token>",
      "prefixes": ["nasdaq/", "cme/"],
      "write": false
    },
    {
      "token": "<research token>",
      "prefixes": ["research/"],
      "append_bytes_per_s": 50000000
    }
  ]
}
```

| Field                | Default  | What it does                                                                                        |
| -------------------- | -------- | --------------------------------------------------------------------------------------------------- |
| `token`              | required | The secret.                                                                                         |
| `prefixes`           | required | Streams this token reaches.                                                                         |
| `read`               | `true`   | May read: cursor reads, seeks, event-time reads, live feeds, latest values, reader-group positions. |
| `write`              | `true`   | May append and delete.                                                                              |
| `append_bytes_per_s` | none     | An append rate limit. See below.                                                                    |

**How prefixes match.** A prefix ending in `/` or `.` reaches every stream whose name starts
with it. A prefix without one, such as `nasdaq`, reaches `nasdaq` itself and names that go on
with `/` or `.` (`nasdaq/trades`, `nasdaq.book`), never `nasdaq-bx/...`. The node warns
about such prefixes at startup. End them with `/`.

**What a scoped token never reaches**, whatever its prefixes: the node's internal streams
(names starting with `__`), node status, repair, and replication. It can't open a feed of
every stream either.

**A commit is a write a reader makes.** A read-only token can still commit its reader group's
position. Positions are bounded (a group name is 1 to 255 bytes, a position at most 1 MiB),
so that's not an open door.

### What the node refuses

The node checks the token setup when it opens, so mistakes fail closed. It refuses to start
with an empty token, a `peer_token` equal to `token`, scoped tokens without a `peer_token`, the
same token given twice, an empty prefix, an `append_bytes_per_s` of 0 (use `"write": false`),
or a misspelled field in a token entry:

```text
Error: scoped tokens need a peers' token (peer_token): the unscoped token would make a peer
```

### Append rate per token

This limit is applied by the [Enterprise edition](/editions). The open-source node doesn't apply it.

`append_bytes_per_s` caps a token's appends, with up to one second's worth of burst. An append
over the rate waits; one that would wait more than half a second is refused with the answer
the SDK already retries, so nothing is lost and the writer slows down. Reads, the unscoped
token and peers are never limited.

The rate is counted once for the whole cluster, by one node chosen per
token. If that node goes down, a new count starts, which grants one extra burst.

`/metrics` shows each token's traffic and waits under its prefixes, never the token itself:
`leader0_token_appends_total`, `leader0_token_append_bytes_total`,
`leader0_token_requests_total`, `leader0_token_sent_bytes_total`,
`leader0_token_refused_total`, `leader0_token_rate_wait_microseconds_total` and
`leader0_token_over_rate_total`, labelled `token="nasdaq/"` (a token with several prefixes is
labelled with them joined by commas; the unscoped token is `token="*"`).

### Changing tokens

Static tokens in the config file, scoped ones included, work in both editions. Adding or
revoking one is a config change and a restart.

## TLS

Add a `tls` section to every node's config. The node's listener then accepts only TLS, and it
dials its peers with TLS.

```json
{
  "tls": {
    "cert": "/etc/leader0/tls/node.pem",
    "key": "/etc/leader0/tls/node.key",
    "ca": "/etc/leader0/tls/ca.pem"
  },
  "peers": [
    { "id": 1, "domain": "zone-b", "addr": "tls://leader0-1.internal:7000" },
    { "id": 2, "domain": "zone-c", "addr": "tls://leader0-2.internal:7000" }
  ]
}
```

| Field  | What it is                                                                                      |
| ------ | ----------------------------------------------------------------------------------------------- |
| `cert` | The node's certificate chain, PEM.                                                              |
| `key`  | Its private key, PEM.                                                                           |
| `ca`   | CA certificates, PEM, that peers' certificates are checked against. A node with peers needs it. |

Addresses become `tls://host:port`, in `peers` and in what clients get. The dialing side checks
the certificate against its CAs and against the host in the address, so the host must be in
the certificate's subject alternative names.

Clients:

- **CLI:** add `"ca": "/path/ca.pem"` to `cluster.json` and use `tls://` addresses.
- **Rust SDK:** call `leader0_client::trust_ca(path)` before `Client::connect`, with
  `tls://` addresses.
- **Go SDK:** set `client.TLS` to a `*tls.Config` before the first request (nil `RootCAs`
  uses the system's CAs).
- **Python SDK:** pass `ca_file` or `ssl_context` to the client (neither: the system's CAs).
- **TypeScript SDK:** pass `ca` (PEM) in the client's options (none: the system's CAs).

TLS is rustls with the ring provider. Tokens still say who's asking; TLS only protects the
connection. There are no client certificates.

### All or nothing

A node with `tls` refuses to start with a `tcp://` peer, and a node without it refuses a
`tls://` peer. A mix would send the peers' token in the clear one way. A plain client
connecting to a TLS node gets its connection closed. A client that never finishes its
handshake is dropped after 5 s.

So turning TLS on is **not a rolling change**: every address changes at once. Plan a stop of
the whole cluster. The same goes for adopting `peer_token`: a node that has it refuses peers
that don't.

### Rotating certificates

No restart needed. On each handshake the node checks the modification times of `cert` and
`key`, and reloads the pair if either changed. If the new pair doesn't load, or the key doesn't
match the certificate (you've replaced one file and not yet the other), the node keeps serving
the old pair and logs why.

Replace each file with a rename (write `node.pem.new`, then `mv`), so the node never reads a
half-written file.

A new **CA** is read only at startup: changing `ca` takes a restart.

## Encrypted data directory

```json
{ "require_encrypted_volume": true }
```

With this set, the node refuses to start unless `data_dir` is on a dm-crypt device (LUKS), or
on something stacked on one (LVM on LUKS):

```text
Error: data_dir /var/lib/leader0 is not on an encrypted volume (no dm-crypt device below it), and require_encrypted_volume is set
```

It's a best-effort check for dm-crypt only. Other encryption is refused even though it
encrypts: cloud volume encryption below the machine (EBS, a KMS key), ZFS native encryption,
fscrypt, self-encrypting drives. And the check goes by the device name cryptsetup gives, which
root can give any device. Off by default.

## Limits

- Tokens and rates are static config: adding, changing or revoking one takes a restart.
- No per-writer authorization inside a stream: a token that may write a stream may write as
  any writer name.
- `/metrics` is plain HTTP with no token, and it names streams and reader groups. Bind
  `listen_metrics` where only your scraper can reach it.
- One set of trusted CAs per process, read once.
- Not rolling: turning on TLS, adopting `peer_token`, changing the CA.
