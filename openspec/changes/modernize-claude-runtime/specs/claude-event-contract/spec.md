# claude-event-contract

## Purpose

Deliver a host-neutral, ordered Claude event stream with correct terminal outcomes and attributable diagnostics across both supported drivers.

## ADDED Requirements

### Requirement: Stream and full-message reconciliation

Consumers SHALL receive text, thinking, signatures and completed assistant content without duplication or loss when partial events and completed snapshots both arrive.

#### Scenario: Partial and full output

- **WHEN** text deltas precede a full assistant snapshot
- **THEN** the emitted final content contains each segment once

#### Scenario: Snapshot-only output

- **WHEN** Claude emits a completed assistant message without preceding deltas
- **THEN** the same usable assistant content is delivered

#### Scenario: Previous snapshot during a newer stream

- **WHEN** a snapshot of a completed previous assistant message arrives after a newer streamed message starts
- **THEN** the newer message remains the active target for its unlabelled delta and stop frames, and a parked tool round can finish without losing that message boundary

### Requirement: Terminal errors and accounting

A turn SHALL finish exactly once with success, error or aborted status, preserving usage, model attribution, available cost, is_error, error subtypes and actionable error content.

#### Scenario: Nonstandard error subtype

- **WHEN** a result reports execution, maximum-turn, budget or structured-output exhaustion, or is_error is true
- **THEN** the turn reports error rather than successful completion

#### Scenario: Abort racing result

- **WHEN** abort and result arrive concurrently
- **THEN** one terminal outcome is delivered and no later content mutates the completed turn

### Requirement: Modern event families

The runtime SHALL preserve initialization, retries, rate limits, compaction/status, tool progress, hooks, task/subagent linkage, user-input/dialogs and reset signals as normalized observations or explicit capability-dependent outcomes.

#### Scenario: Retry liveness

- **WHEN** Claude reports a retry or transient overload before a later successful result
- **THEN** progress remains observable and the turn is not prematurely marked failed

#### Scenario: Attributed child activity

- **WHEN** task or subagent traffic includes parent/tool/session identifiers
- **THEN** progress retains that attribution and does not become a main-assistant tool proposal

#### Scenario: Initialization failure

- **WHEN** init reports failed MCP or runtime initialization
- **THEN** the failure is observable before a misleading empty success

### Requirement: Additive protocol handling

Unknown optional fields and event families SHALL have explicit ignore/diagnostic behavior; malformed required fields SHALL fail the affected operation without exposing secrets.

#### Scenario: New optional event

- **WHEN** a new event subtype appears in otherwise valid traffic
- **THEN** a bounded sanitized diagnostic records its type and supported output continues

#### Scenario: Malformed required correlation

- **WHEN** an interaction omits a required request or tool ID
- **THEN** the operation fails explicitly and no uncorrelated action is approved

### Requirement: Bind a refusal to one issued prompt

Both transports SHALL assign fresh UUIDs to ordinary OMP subscription prompts, separate from steering receipts. Before normalization discards native error fields, the adapter SHALL require a verified initialization and exact single prompt echoes in the same session on the assistant and the terminal result. Each frame must echo the issued UUID as both the primary UUID and the sole member of its consumed prompt list. A missing terminal can only release the original unclassified failure.

#### Scenario: Ambiguous attribution

- **WHEN** an echo is missing, stale, folded, replayed, interleaved, nested, or conflicts with the issued UUID or verified session
- **THEN** no subscription refusal is attributed to the round

#### Scenario: Incomplete or superseded error

- **WHEN** an assistant refusal lacks a matching failed terminal result, or the turn is interrupted
- **THEN** no plan-limit signal is emitted and the driver retains its ordinary error and cancellation handling

#### Scenario: Another ordinary prompt in a resident session

- **WHEN** the same live session reports initialization again for a new prompt and the request status echoes just that prompt
- **THEN** the new prompt can independently qualify, while historical initialization, assistant or result frames and conflicting lifecycle echoes cannot
- **AND** diagnostic pings provide no rejection or reset evidence

#### Scenario: Fresh prompt after history restoration

- **WHEN** the initial prompt included replayed history and a later ordinary prompt in the same process does not
- **THEN** the later prompt can independently prove a refusal with its own UUID

#### Scenario: Native tool progress before rejection

- **WHEN** the same prompt produces native tool activity before the rejection
- **THEN** the refusal still requires both exact single prompt echoes, even when a producer only echoes on the first assistant message and the final result
- **AND** a missing echo on the rejecting assistant leaves the refusal unclassified

#### Scenario: Unexpected end of stream

- **WHEN** a candidate refusal is waiting for its result and the native process ends
- **THEN** the original unclassified failure reaches the host before the transport error

#### Scenario: Native refusal still awaiting a result

- **WHEN** the transport is still open and the host has not interrupted the request
- **THEN** elapsed time alone cannot settle the refusal before its terminal result

#### Scenario: Prompt at the CLI wire limit

- **WHEN** an ordinary prompt fits the one MiB CLI frame limit only without the optional UUID
- **THEN** the CLI preserves the full prompt, cancels the unsent correlation and cannot mark that turn limited
- **AND** an oversized original prompt still fails, and steering receipts remain mandatory
