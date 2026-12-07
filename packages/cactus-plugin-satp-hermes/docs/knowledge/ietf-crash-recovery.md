# SATP Gateway Crash Recovery, draft -06 — reference

What `draft-belchior-satp-gateway-recovery-06` specifies, section by section,
and what SATP Hermes implements of it. The draft text is authoritative.
References written with a section sign, such as §5.3.1, are to the draft.
A reference to a section by name is to this file.

| | |
|---|---|
| Draft | [`draft-belchior-satp-gateway-recovery-06`](https://www.ietf.org/archive/id/draft-belchior-satp-gateway-recovery-06.txt), 28 July 2026, expires 29 January 2027 |
| Authors | R. Belchior (INESC-ID); M. Correia and A. Augusto (INESC-ID, Técnico Lisboa); T. Hardjono (MIT) |
| Status | Individual Internet-Draft, intended status Informational. -06 was the latest revision on the [datatracker](https://datatracker.ietf.org/doc/draft-belchior-satp-gateway-recovery/) on 2026-12-04. |
| Editor's copy | [ietf-satp.github.io](https://ietf-satp.github.io/draft-belchior-satp-gateway-recovery/draft-belchior-satp-gateway-recovery.html) |
| Source and issues | [github.com/ietf-satp/draft-belchior-satp-gateway-recovery](https://github.com/ietf-satp/draft-belchior-satp-gateway-recovery) |
| SATP core cited by the draft | `draft-ietf-satp-core-14`, as an informative reference |
| SATP core followed by SATP Hermes | `draft-ietf-satp-core-16` (`specVersion` in `package.json`), under the wire version `v13` (`SATP_CORE_VERSION`, proto package `cacti.satp.v13`) |
| Crash recovery version in the code | `v06` (`SATP_CRASH_VERSION`) |

Related:

- [integration-architecture.md](./integration-architecture.md): how the
  gateway implements the draft.
- [temporal-ts.md](./temporal-ts.md): how the gateway uses Temporal.
- [Operations guide](../../../../docs/docs/satp-hermes/crash-recovery.md):
  configuration and running the test suite.

## 1. Scope (§1)

The draft specifies a crash recovery mechanism for SATP, made of a
self-healing sub-protocol and a rollback sub-protocol, so that an asset
transfer stays atomic when a gateway crashes. It defines:

1. a logging model;
2. the modes in which a log can be stored;
3. a log storage API;
4. the format of a log entry;
5. the recovery and rollback procedures and their messages.

It treats SATP as an atomic commitment protocol (2PC or 3PC). The origin
gateway is the coordinator and the destination gateway the participant. The
procedures do not depend on which SATP message was being processed when the
gateway crashed.

Two ways of staying available are considered: the crashed gateway comes back
(self-healing mode), or a backup gateway takes over (primary-backup mode).

Core-16 does not define recovery. Its §10.8 leaves session recovery and
resumption to a separate specification, which is this draft.

```mermaid
graph LR
  subgraph SatpCore["SATP Core — draft-ietf-satp-core"]
    P1["Phase 1:<br/>Transfer Initiation"]
    P2["Phase 2:<br/>Lock-Evidence"]
    P3["Phase 3:<br/>Commitment Establishment"]
  end
  subgraph CrashRecovery["Crash Recovery — draft-belchior-satp-gateway-recovery-06"]
    CR["Crash Recovery<br/>Sub-Protocol"]
    RB["Rollback<br/>Sub-Protocol"]
    SR["Session<br/>Resumption"]
  end

  P1 -->|"logged at each step"| CR
  P2 -->|"logged at each step"| CR
  P3 -->|"logged at each step"| CR
  CR -->|"if unrecoverable in time"| RB
  SR -->|"primary-backup only"| CR

  classDef coreNode fill:#22c55e,stroke:#16a34a,stroke-width:3px,color:#ffffff,rx:10,ry:10
  classDef recoveryNode fill:#fbbf24,stroke:#f59e0b,stroke-width:3px,color:#1a1a1a,rx:10,ry:10

  class P1,P2,P3 coreNode
  class CR,RB,SR recoveryNode
```

## 2. Terminology (§2)

| Term | Meaning in the draft |
|---|---|
| Gateway | The services that connect to at least one network or system and implement SATP. |
| Primary gateway | The node selected to act as gateway in an asset transfer. |
| Backup gateway | The node selected to act as backup to a primary gateway. |
| Origin gateway | Initiates the transfer. Coordinator of the atomic commitment protocol. |
| Destination gateway | Target of the transfer. Follows the origin gateway's instructions. |
| Message flow parameters | Parameters and payload of a message flow between two gateways. |
| Log | Set of log entries ordered by creation time. |
| Public (shared) log | A log several gateways can read and write. |
| Private log | A log only one gateway can read and write. |
| Log entry | What a gateway persists about one step of a message flow. |
| Log data | What a gateway retains about a message exchanged in a transfer. |
| Log format | The format of the log data a gateway generates. |
| Atomic commit protocol (ACP) | A protocol that guarantees assets taken from one network are persisted in the other. Examples: 2PC, 3PC. |
| Fault | An event that alters the expected behaviour of a system. |
| Crash-fault tolerant model | A model in which the system keeps working despite a set of faulty components. |

## 3. Logging model (§3)

The log is a stack of entries; a new entry goes on top. For each protocol
step, a gateway writes an entry immediately before and immediately after
executing the operation.

| Primitive | Kind | What it does |
|---|---|---|
| `writeLogEntry(e, L)` | write | Appends entry `e` to log `L`. |
| `getLogEntry(i, L)` | read | Returns the entry with index `i` of log `L`. |
| `getLogLength(L)` | read | Number of entries in `L`. |
| `getLogDiff(l1, l2)` | read | The difference between two logs. |
| `getLastEntry(L)` | read | The last entry of `L`. |
| `getLog(L)` | read | The whole log. |
| `updateLog(l1, l2)` | write | Updates `l1` from `l2`, using `getLogDiff` and `writeLogEntry`. |

The first two are the primitives. The draft builds the other five from
them.

The figures write an entry as `<phase, sequence number, operation>`. An
operation name carries one of five prefixes (§4):

| Prefix | Meaning |
|---|---|
| `init-` | The node states its intention to execute the operation. |
| `exec-` | The node is executing the operation. |
| `done-` | The node executed the step successfully. |
| `ack-` | The node acknowledges a message received from the other node. |
| `fail-` | The node failed to execute the step. |

In Figure 1, G1 writes `init-validate` and asks G2 to validate. G2 writes
`exec-validate`, runs the validation, writes `done-validate`, writes
`ack-validate` and answers. Figure 2 shows the same four entries for the
lock assertion, with an optional write of the lock-assertion receipt between
`done-` and `ack-`.

## 4. Log storage (§3.3, §3.4)

### 4.1 Storage modes (§3.3)

A gateway keeps a private enterprise log, and a state log that can be public
or private, centralized or decentralized.

| Mode | Where entries live | What the draft says about it |
|---|---|---|
| Public decentralized | A public decentralized log, for example a blockchain or IPFS. Entries are not encrypted. | Best accountability, availability and integrity, and shorter dispute resolution. Can leak information. Recommended for relay mode, where the gateways belong to different organizations. |
| Public decentralized, hashes only | The same, but only a hash of each entry and metadata is published. | The storage acts as a notary. Availability is lower: the entries themselves must be requested from the counterparty. |
| Public centralized | A bulletin that several organizations control. | It can be updated or removed at any time. Accountability needs copies held by conflicting parties. Availability and integrity come from redundancy. |
| Private centralized | Locally or in a cloud service. Not shared by default. | Fastest. Weaker integrity and availability. Logs are requested from the counterparty when needed. |
| Private decentralized | A private blockchain. Shared with other gateways by default. | No further detail. |

When gateways of different institutions take part in a transfer, the draft
says the storage mode should be a decentralized log storage.

Recovery differs by mode. With a shared log, the crashed gateway updates its
log with `getLogDiff` against the shared log. With a private log, it needs
the counterparty's most recent log, which is the mode that needs the most
trust. With published hashes, it requests the entries from the counterparty
and checks them against the hashes.

### 4.2 Log storage API (§3.4)

| Function | Parameter | Endpoint | Returns |
|---|---|---|---|
| Append an entry | `logId` | `POST /writeLogEntry/:logId` | Index of the last entry (string) |
| Get an entry | `id` | `GET getLogEntry/:id` | The entry |
| Length of the log | none | `GET getLogLength` | The length (string) |
| Difference to the current log | `log` | `POST /getLogDiff/:log` | The difference |
| Last entry | none | `GET getLastEntry` | The entry |
| Whole log | none | `GET getLog` | The log |

A response is JSON with two fields, `success` and `response_data`. The API
MUST answer 200 on success and 5XX on failure.

## 5. Log entry format (§4)

JSON is recommended; other formats are allowed.

Fields the draft lists as mandatory and generated by SATP:

| Field | Content |
|---|---|
| Version | SATP protocol version (major, minor) |
| Session ID | Identifier of the session ("UUIDv2") |
| Context ID | Identifier of the session context, from the setup-stage draft |
| Sequence Number | Monotonically increasing counter that identifies a message of a session |
| SATP Phase | Current phase |
| Resource URL | Location of the resource |
| Developer URN | Assertion of developer or application identity |
| Action/Response | GET or POST and arguments, or a response code |
| Credential Profile | Type of authentication, for example SAML, OAuth, X.509 |
| Credential Block | Credential token, certificate or string |
| Payload Profile | Asset profile provenance and capabilities |
| Application Profile | Vendor or application specific profile |
| Payload | Payload of the message, specific to the phase |
| Payload Hash | Hash of the payload |

Fields the draft adds for crash recovery:

| Field | Marked REQUIRED | Content |
|---|---|---|
| `timestamp` | yes | When the entry was generated, "UNIX format" |
| `origin_gateway_pubkey` | yes | Public key of the gateway that initiates the transfer |
| `origin_gateway_system` | yes | Id of the source network |
| `destination_gateway_pubkey` | yes | Public key of the destination gateway |
| `destination_gateway_system` | yes | Id of the destination gateway, as worded. The origin field names the network. |
| `logging_profile` | yes | Profile of the logging procedure. Default: local store |
| `Message_signature` | yes | The gateway's ECDSA signature over the entry |
| `Last_entry_hash` | yes | Hash of the previous entry |
| `Access_control_profile` | yes | Who may read the entry. Default: only the gateway that wrote it |
| `Operation` | not marked | One of the five operation kinds of the logging model |
| `recovery message` | optional | Type of recovery message, when the gateway is recovering |
| `recovery payload` | optional | Payload of that recovery message |

## 6. Recovery procedure (§5.1, §5.2)

A gateway fails by crashing, that is, by becoming silent.

| Mode | Assumption |
|---|---|
| Self-healing | The gateway eventually recovers. It keeps its long-term keys and can re-establish its TLS connections. |
| Primary-backup | The gateway may never recover. The failure is detected by timeout, using heartbeat messages and a conservative period, and a backup takes the role of the primary. |

In both modes the gateways then follow the same three steps:

1. **Crash communication.** The recovered node sends RECOVER to the
   counterparty.
2. **State update.** With a shared log, the recovered gateway updates its
   log from it. Without one, the counterparty answers RECOVER with
   RECOVER-UPDATE carrying its log, and the recovered gateway rebuilds its
   log with `getLogDiff`. Both gateways now hold the same state.
3. **Recovery communication.** The recovered gateway confirms with
   RECOVER-UPDATE-ACK and the counterparty acknowledges with
   RECOVER-SUCCESS.

"Finally, the gateway resumes the normal execution of SATP (session
resumption)."

```mermaid
stateDiagram-v2
  [*] --> RUNNING : Transfer started

  RUNNING --> CRASHED : Gateway crashes (becomes silent)

  CRASHED --> RESTARTED : Self-healing mode, the same gateway comes back with its keys
  CRASHED --> SESSION_RESUMPTION : Primary-backup mode, a backup detects the crash by timeout
  SESSION_RESUMPTION --> RESTARTED : Counterparty accepts the backup (section 6.1)

  RESTARTED --> STATE_SYNC : Send RECOVER
  STATE_SYNC --> LOG_UPDATED : Receive RECOVER-UPDATE, apply the log diff
  LOG_UPDATED --> RECOVERY_CONFIRMED : Send RECOVER-UPDATE-ACK, receive RECOVER-SUCCESS

  RECOVERY_CONFIRMED --> RUNNING : Resume SATP

  RUNNING --> ROLLING_BACK : Recovery not done within the transfer timeout (section 5.2.2)
  ROLLING_BACK --> ROLLED_BACK : ROLLBACK and ROLLBACK-ACK exchanged
  ROLLED_BACK --> [*] : Transfer aborted
```

Per SATP flow (§5.2):

- **Transfer initiation** follows the three steps above.
- **Lock-evidence** follows them too, with a deadline. Ledgers were changed
  in this flow, so recovery should finish within the timeout specified for
  the asset transfer. Otherwise the rollback protocol applies.
- **Commitment establishment.** A transaction on a ledger cannot be undone;
  it is reverted by a new transaction with the contrary effect. Each gateway
  keeps a rollback list of the transactions that may have to be reverted:

  | Draft step | Rule |
  |---|---|
  | 2.1A | Add the pre-lock transaction to the origin gateway's list. |
  | 2.1B | If the request is denied, abort and roll back on the origin gateway. |
  | 3.4A | Add the lock transaction to the origin gateway's list. |
  | 3.4B | If the commit fails, abort and roll back on the origin gateway. |
  | 3.6A | Add the create-asset transaction to the destination gateway's list. |
  | 3.8 | If the commit succeeds, confirmed by the final receipt, SATP terminates (3.9). |
  | after 3.8 | If the last commit fails, abort and roll back on both gateways. |

```mermaid
flowchart TD
  A(["Transfer in progress"]) --> B{"A gateway crashes?"}
  B -->|"No"| A
  B -->|"Yes"| C{"Recovery mode?"}

  C -->|"Self-healing"| D["The gateway restarts<br/>and keeps its keys"]
  C -->|"Primary-backup"| E["A backup detects the crash<br/>by timeout"]

  E --> F["Session resumption<br/>certificate checks of section 6.1"]
  F --> G["The backup acts for the crashed gateway"]
  D --> H["Send RECOVER to the counterparty"]
  G --> H

  H --> I["Counterparty computes the log diff<br/>from the sequence number in RECOVER"]
  I --> J["Counterparty sends RECOVER-UPDATE"]
  J --> K["Recovered gateway updates its log"]
  K --> L{"Log consistent?"}
  L -->|"Yes"| M["Send RECOVER-UPDATE-ACK"]
  L -->|"No"| N["RECOVER-DISPUTE<br/>named in section 5.3.3, not defined"]
  M --> O["Counterparty sends RECOVER-SUCCESS"]
  O --> P(["Resume SATP"])

  B -->|"Not recovered within<br/>the transfer timeout"| Q["Rollback starts"]
  Q --> R["Undo own ledger actions<br/>for example UNLOCK, BURN"]
  R --> S["Send ROLLBACK"]
  S --> T["Counterparty undoes its ledger actions"]
  T --> U["Counterparty sends ROLLBACK-ACK"]
  U --> V(["Transfer aborted"])

  classDef startEnd fill:#22c55e,stroke:#16a34a,stroke-width:3px,color:#ffffff,rx:10,ry:10
  classDef decisionNode fill:#fbbf24,stroke:#f59e0b,stroke-width:3px,color:#1a1a1a
  classDef processNode fill:#4ade80,stroke:#22c55e,stroke-width:3px,color:#065f46,rx:10,ry:10
  classDef errorNode fill:#ef4444,stroke:#dc2626,stroke-width:3px,color:#ffffff,rx:10,ry:10

  class A,P,V startEnd
  class B,C,L decisionNode
  class D,E,F,G,H,I,J,K,M,O,Q,R,S,T,U processNode
  class N errorNode
```

## 7. Messages (§5.3)

The draft calls these SATP-2PC messages. They follow the log entry format,
and the message type goes in the `recovery message` field of a log entry.

| Message | Defined in | Sent by | Message type |
|---|---|---|---|
| RECOVER | §5.3.1 | The crashed gateway, with its most recent state | `urn:ietf:SATP-2pc:msgtype:recover-msg` |
| RECOVER-UPDATE | §5.3.2 | The counterparty, with the entries the recovered gateway lacks | `urn:ietf:SATP-2pc:msgtype:recover-update-msg` |
| RECOVER-UPDATE-ACK | §5.1 and the figures only | The recovered gateway | none of its own, see "Open points" |
| RECOVER-SUCCESS | §5.3.3 | The counterparty | `urn:ietf:SATP-2pc:msgtype:recover-update-ack-msg`, as printed |
| ROLLBACK | §5.3.4 | The gateway that initiates a rollback | `urn:ietf:SATP-2pc:msgtype:rollback-msg` |
| ROLLBACK-ACK | §5.3.5 | The other gateway, once its rollback is done | `urn:ietf:SATP-2pc:msgtype:rollback-ack-msg` |

Fields per message. R is a field the draft marks REQUIRED; x is a field it
lists without that mark.

| Field | RECOVER | RECOVER-UPDATE | RECOVER-SUCCESS | ROLLBACK | ROLLBACK-ACK |
|---|---|---|---|---|---|
| Session ID | x | x | x | x | x |
| Context ID | x | x | x | x | x |
| Message Type | R | R | R | R | R |
| SATP phase (latest registered) | x | | | | |
| Sequence number (latest registered) | x | | | | |
| Is_Backup | R | | | | |
| New Identity Public Key (backup only) | x | | | | |
| Last_entry_timestamp | R | | | | |
| Hash Recover Message | | R | | | |
| Recovered logs | | x | | | |
| Hash Recover Update Message | | | R | | |
| success | | | x | x | x |
| entries changed (hashes of appended entries) | | | x | | |
| actions performed (for example UNLOCK, BURN) | | | | x | x |
| proofs (specific to the network) | | | | x | x |
| Sender Signature | R | R | R | R | R |

On receiving RECOVER, the counterparty computes the difference between the
entry at the received sequence number and its latest entry, and sends that
in RECOVER-UPDATE.

## 8. Examples (§5.4)

**Crash before a command was issued (§5.4.1).** G1 writes `init-validate`
and crashes before sending anything. After it recovers, the exchange is
RECOVER, RECOVER-UPDATE, RECOVER-UPDATE-ACK, RECOVER-SUCCESS, and G1 goes on
with its next step.

**Crash after a command was issued (§5.4.2).** G1 crashes after sending. G2
does its part and finds G1 silent. The numbers are the figure's.

```mermaid
sequenceDiagram
  participant G1 as G1 (crashes, recovers)
  participant G2 as G2
  participant LOG as Log API

  G1 ->> LOG: [1] writeLogEntry 1, 1, init-validate
  G1 ->> G2: [2] 1, 1, init-validate
  Note over G1: [3] Crash
  G2 ->> LOG: [4] writeLogEntry exec-validate
  G2 ->> G2: [5] execute validate
  G2 ->> LOG: [6] writeLogEntry done-validate
  G2 ->> LOG: [7] writeLogEntry ack-validate
  G2 --x G1: [8] 1, 2, init-validate-ack (G2 finds G1 crashed, by timeout)
  Note over G1: [9] Recover
  G1 ->> G2: [10] 1, 2, RECOVER
  G2 ->> LOG: [11] getLogEntry(i)
  LOG -->> G2: [12] log entries
  G2 ->> G1: [13] 1, 3, RECOVER-UPDATE
  G1 ->> G1: [14] process log
  G1 ->> LOG: [15] 1, 4, writeLogEntry
  G1 ->> G2: [16] 1, 5, RECOVER-UPDATE-ACK
  G2 ->> G1: [17] 1, 6, RECOVER-SUCCESS
  G1 ->> LOG: [18] 1, 7, init-validateNext
```

**Rollback after the counterparty crashed (§5.4.3).** G1 crashes in the
commitment flow. G2 times out and rolls back on its own. When G1 recovers,
it learns of the rollback from the log, rolls back too, and reports it with
ROLLBACK-ACK. No ROLLBACK message appears in this figure.

```mermaid
sequenceDiagram
  participant G1 as G1 (crashes, recovers)
  participant G2 as G2
  participant LOG as Log API

  G1 ->> G2: [1] 3, 1, COMMIT-PREPARE
  Note over G1: [2] Crash
  G2 --x G1: [3] 3, 2, COMMIT-PREPARE-ACK (G2 finds G1 crashed, by timeout)
  Note over G2: [4] Timeout
  G2 ->> LOG: [5] writeLogEntry exec-rollback
  G2 ->> G2: [6] execute rollback
  G2 ->> LOG: [7] writeLogEntry done-rollback
  G2 ->> LOG: [8] writeLogEntry ack-rollback
  Note over G1: [9] Recover
  G1 ->> G2: [10] 3, 3, RECOVER
  G2 ->> LOG: [11] getLogEntry(i)
  LOG -->> G2: [12] log entries
  G2 ->> G1: [13] 3, 4, RECOVER-UPDATE
  G1 ->> G1: [14] process log
  G1 ->> LOG: [15] 3, 5, writeLogEntry
  G1 ->> G2: [16] 3, 6, RECOVER-UPDATE-ACK
  G2 ->> G1: [17] 3, 7, RECOVER-SUCCESS
  Note over G1: [18] G1 discovers that G2 rolled back
  G1 ->> G1: [19] Rollback
  G1 ->> G2: [20] 3, 8, ROLLBACK-ACK
```

## 9. Primary-backup mode (§6)

In this mode a session resumption phase comes first, and then the gateways
run the recovery procedure described above.

Every gateway is assumed to hold a valid X.509 certificate issued by its
owner, the entity legally responsible for it. The extensions of that
certificate list the hashes of the authorized backup gateways. When the
primary crashes, a replacement is bootstrapped with the latest version of
the local state. The counterparty then checks three things before a new TLS
session is created:

1. the backup's certificate validates along a certification path up to a
   trusted root, which can be the VASP's CA;
2. the crashed gateway and the backup have the same parent certificate, so
   they belong to the same authority;
3. the hash of the backup's certificate is in the list in the crashed
   gateway's certificate extensions.

The backup in turn names its own replacements in its certificate
extensions.

```mermaid
sequenceDiagram
  participant G1 as G1 primary gateway
  participant B as B backup gateway
  participant G2 as G2 counterparty gateway

  Note over G1: Crashes and may never recover
  Note over B: Detects the failure by timeout<br/>(heartbeat messages, conservative period)
  Note over B: Bootstrapped with the latest version of the local state

  B ->> G2: Presents its X.509 certificate
  G2 ->> G2: [1] Validate the certification path up to a trusted root
  G2 ->> G2: [2] Parent certificate of B equals parent certificate of G1
  G2 ->> G2: [3] Hash of B's certificate is listed in the extensions of G1's certificate
  G2 -->> B: New TLS session

  B ->> G2: RECOVER with Is_Backup true and New Identity Public Key
  Note over B,G2: Recovery continues as in self-healing mode (section 5)
```

## 10. Security, performance, assumptions (§7, §8, §9)

Security (§7):

- The channel between gateways is assumed trusted, authenticated, secure
  and reliable, using TLS/HTTPS. The log storage service is assumed to
  protect the confidentiality and integrity of the logs, stored and in
  transit, and to authenticate and authorize its clients.
- The protocol tolerates crash faults. It does not tolerate Byzantine
  faults: both gateways are considered trusted, and logs are assumed not to
  be tampered with or lost.
- Every log entry contains a hash of its payload. An entry "might be signed
  by its creator" when non-repudiation is needed.
- Access is controlled through the access control profile of an entry.
  Authentication happens at the log storage API.
- The nodes that run the log storage API, or the gateways, can be hardened
  with technologies such as Intel SGX.

Performance (§8): after the TLS handshake, messages are authenticated with
symmetric-key operations, so a persistent TLS connection is fast enough to
exchange log entries. After a crash, gateways make their best effort to
resume the session.

Assumptions (§9): a crashed gateway eventually recovers, within a fixed
time, or is replaced; and the log API is reliable, serving every request
within a pre-defined bound.

## 11. Open points in -06

Points where the text leaves a choice or contradicts itself, and what SATP
Hermes does about each. They may be useful as input to the next revision.

| # | Point | Where | What SATP Hermes does |
|---|---|---|---|
| 1 | RECOVER-UPDATE-ACK is used but has no definition. The section titled RECOVER-SUCCESS carries the message type `recover-update-ack-msg` and describes both directions: the recovered gateway reporting that its log was updated, and the counterparty acknowledging. | §5.1, §5.3.3, figures | Two messages. RECOVER-UPDATE-ACK keeps the draft's message type. RECOVER-SUCCESS uses `urn:ietf:SATP-2pc:msgtype:recover-success-msg`, which is not in the draft. Both carry the hash of RECOVER-UPDATE, `success` and `entries changed`. |
| 2 | RECOVER-DISPUTE is named and never defined. | §5.3.3 | No such message. A RECOVER-UPDATE that fails validation is refused; the recovery attempt then times out and is retried. |
| 3 | ROLLBACK and ROLLBACK-ACK carry no hash of an earlier message, unlike the RECOVER family, so nothing ties an ack to a request. | §5.3.4, §5.3.5 | ROLLBACK-ACK carries `hash_rollback_message`, an extension. It also carries `failed_actions`, and its proofs are structured. |
| 4 | The figure shows ROLLBACK-ACK with no ROLLBACK before it, and the paragraph under the heading repeats the one of §5.4.2. | §5.4.3 | An ack with an empty hash is accepted only by a gateway that sent no ROLLBACK. See also point 5. |
| 5 | §5.3.5 has the counterparty send ROLLBACK-ACK to the recovered gateway. In the figure the recovered gateway sends it. | §5.3.5, §5.4.3 | The gateway that receives ROLLBACK answers with ROLLBACK-ACK, whichever of the two crashed. A gateway that comes back after the counterparty rolled back has its RECOVER refused; it then rolls back and sends ROLLBACK itself. |
| 6 | Who assigns the sequence number, and whether both gateways share one space, is not said. The figures count in one shared space. Core-16 has no sequence number. | §4, §5.4 | Each gateway counts the messages it builds. RECOVER-UPDATE therefore sends the counterparty's own entries from the reported number, inclusive. |
| 7 | The step labels do not match core-16 Figure 2, where lock is 2.1, mint 3.2, burn 3.4, commit-final 3.5, assign 3.6 and transfer-complete 3.9. Rolling back both gateways after the last commit conflicts with core-16 §11.5: an abort after commit-final is not effective. | §5.2.3 | Follows core-16. Nothing is undone once the source asset was burned or the destination received commit-final. |
| 8 | "The timeout specified for the asset transfer" is not tied to a field. | §5.2.2 | The session's `maxTimeout`, else the gateway's `crashRecoveryTimeoutMs`, and never past `lockAssertionExpiration`. |
| 9 | The procedure ends with "resumes the normal execution of SATP (session resumption)" and does not say which gateway sends what next. Section 6 uses "session resumption" for the primary-backup handover. | §5.1, §6 | Implemented for self-healing mode, without a message: the application calls `SATPManager.resume` on the gateway that recovered, the server serves requests again, and the client sends its last stored request again. A rebuilt gateway holds its messages unchanged, a server answers a repeated request with its stored response, and a step a crash cut short runs again after a ledger check. Primary-backup handover is not implemented. |
| 10 | `Message_signature` is REQUIRED on every entry, while the security section says an entry "might be signed". | §4, §7 | Log rows are not signed. Recovery messages are. |
| 11 | The timestamp is "UNIX format" with no unit. Figure 5 shows a number of seconds, Figure 6 a string. | §4 | Epoch milliseconds, as a 64-bit integer on the wire. |
| 12 | The two example entries use different field names, and the second is not closed. | Figures 5, 6 | The wire entry uses the field names of §4 in snake case. |
| 13 | Names differ from core: "Context ID" for core's transfer context id, the URN namespace `urn:ietf:SATP-2pc` for core's `urn:ietf:params:satp:core:msgtype`, and "UUIDv2". | §4, §5.3 | `context_id` carries the session's `transferContextId`. The draft's URNs are kept. Session ids are built from a UUID v4. |
| 14 | Spellings vary: RECOVER-UDPDATE, RECOVER-SUCESS, RECOVERY-UPDATE-ACK, RECOVERY-SUCCESS. | §5.1, §5.3.2, figures | RECOVER-UPDATE, RECOVER-UPDATE-ACK, RECOVER-SUCCESS. |
| 15 | Cross-references point to sections that moved ("Section 3.5", "6.1", "6.2"). The core reference is -14. The reference [AD76] links to the OpenID Connect specification. | throughout, §10 | Not applicable. |

## 12. What SATP Hermes implements

Details are in [integration-architecture.md](./integration-architecture.md).

| Draft item | State | Note |
|---|---|---|
| Entry before and after each operation (§3) | Implemented | The forward flow writes `init`, `exec`, `done` and `fail` rows for every step and every ledger action. It writes no `ack` rows. |
| Log primitives (§3) | Partly | `ILocalLogRepository`. `fetchLogsFromSequence` plays the part of `getLogDiff`. |
| Storage modes (§3.3) | Private centralized only | A local database, SQLite or Postgres. An optional remote repository can publish a signed hash of each entry; recovery does not read it. |
| Log storage API over HTTP (§3.4) | Not implemented | The repository is used in process. |
| Log entry format (§4) | Partly | The wire entry has the 26 fields. Eleven are filled. There is no entry signature and no hash chain. |
| Self-healing recovery (§5.1) | Implemented | Six messages, for a crash of either gateway. |
| Resuming the transfer (§5.1) | Not implemented | The session ends as `RECOVERED`. Servers already answer a repeated request with the stored response; nothing sends one yet. |
| Deadline for recovery (§5.2.2) | Implemented | Recovery is retried, then the session is rolled back. |
| Rollback list (§5.2.3) | Implemented differently | What to undo is read from the log of ledger actions and checked on the ledger. |
| RECOVER, RECOVER-UPDATE, RECOVER-SUCCESS (§5.3.1 to §5.3.3) | Implemented | With RECOVER-UPDATE-ACK as its own message, and a signed receipt for each. |
| ROLLBACK, ROLLBACK-ACK (§5.3.4, §5.3.5) | Implemented | With the extensions of point 3 above. |
| RECOVER-DISPUTE (§5.3.3) | Not implemented | Undefined in the draft. |
| Primary-backup mode (§6) | Not implemented | RECOVER with `is_backup`, or with a new identity key, is refused. |
| Signed messages (§5.3, §7) | Implemented | The gateway key signs every message and receipt. The `/crash` channel does not use the JWS envelope that stages 1 to 3 use. |
