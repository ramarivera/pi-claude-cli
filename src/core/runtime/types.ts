/** Runtime state shapes shared by the runtime modules. */
import {
  type AssistantContent,
  type ClaudeDriverEvent,
  type ClaudeDriverSession,
  type ClaudeRoundEvent,
  type ClaudeRuntimeOptions,
  type ContentDelta,
  type DriverSessionRequest,
  type HistoryInvalidationReason,
  type HostRoundRequest,
  type HostToolCall,
  type HostToolResult,
  type RuntimeError,
  type SessionIdentity,
  type TranscriptMessage,
  type Usage,
} from "../../contracts/index.js";
import { Channel } from "../channel.js";
import { NativeToolDecisions } from "../native-tool-policy.js";
import { NativeResultWaiters } from "../../drivers/native-tool-calls.js";

export interface Message {
  id: string;
  blocks: Map<number, AssistantContent>;
  partialJson: Map<number, string>;
  snapshotIds: Set<string>;
  snapshotIndexes: Map<string, readonly number[]>;
  ended: boolean;
  model?: string;
  usage?: Usage;
  stopReason?: string;
}
export interface ParkedCall {
  call: HostToolCall;
  timer: ReturnType<typeof setTimeout>;
}
export interface CompletedProposal {
  call: HostToolCall;
  dispatched: boolean;
  released: boolean;
  resultForwarded: boolean;
  timer?: ReturnType<typeof setTimeout>;
}
export interface Round {
  request: HostRoundRequest;
  channel: Channel<ClaudeRoundEvent>;
  messages: Map<string, Message>;
  proposals: Map<string, HostToolCall>;
  done: boolean;
  finished: Promise<void>;
  settle: () => void;
  abort?: () => void;
  steeringStop?: AbortController;
  admissionStop?: AbortController;
  steeringPump?: Promise<void>;
  deferredTerminal?: Extract<ClaudeDriverEvent, { type: "turn_end" }>;
}
export interface QueuedSteering {
  contents: readonly (readonly import("../../contracts/index.js").UserContent[])[];
  commandId: string;
  accepted: boolean;
  started: boolean;
  timer?: ReturnType<typeof setTimeout>;
}
export interface Session {
  identity: SessionIdentity;
  driver: ClaudeDriverSession;
  request: HostRoundRequest;
  expected: TranscriptMessage[];
  active?: Round;
  backlog: ClaudeDriverEvent[];
  parked: Map<string, ParkedCall>;
  delivered: Map<string, HostToolResult>;
  completedProposals: Map<string, CompletedProposal>;
  projectedMessages: Set<string>;
  turnId?: string;
  turnUsage: Usage;
  lastCost?: number;
  sequence: number;
  closed: boolean;
  closing?: Promise<void>;
  pump: Promise<void>;
  failure?: RuntimeError;
  invalidated?: HistoryInvalidationReason;
  operations: Set<Promise<void>>;
  queuedSteering?: QueuedSteering;
  continuation?: QueuedSteering;
}

/** A round's projected calls awaiting the host policy, and those it denied first. */
export interface RoundPolicyState {
  awaiting: Set<string>;
  dropped: Set<string>;
}

export interface AcquiredSession {
  session: Session;
  rebuilt: boolean;
  continuation?: boolean;
}

/**
 * State and functions one runtime's modules share. `createClaudeRuntime`
 * builds it once; each function reads what it needs from it when called.
 */
export interface RuntimeContext {
  options: ClaudeRuntimeOptions;
  sessions: Map<string, Session>;
  opening: Map<string, Promise<Session>>;
  acquiring: Map<string, Promise<{ session: Session; rebuilt: boolean }>>;
  invalidated: Map<string, HistoryInvalidationReason>;
  decisions: WeakMap<Session, NativeToolDecisions>;
  nativeResults: NativeResultWaiters;
  releasedNative: Set<string>;
  policyState: WeakMap<Round, RoundPolicyState>;
  finish: (
    session: Session,
    round: Round,
    reason: Extract<ClaudeRoundEvent, { type: "round_end" }>["reason"],
    runtimeError?: RuntimeError,
    terminal?: Extract<ClaudeDriverEvent, { type: "turn_end" }>,
  ) => void;
  track: (session: Session, operation: Promise<void>) => void;
  dispose: (session: Session) => Promise<void>;
  abort: (session: Session, round: Round, cause: RuntimeError) => void;
  reject: (session: Session, cause: RuntimeError) => void;
  policyFor: (round: Round) => RoundPolicyState;
  dropProjected: (session: Session, id: string) => void;
  settlePolicy: (session: Session, id: string) => void;
  nativeCallsOn: (session: Session) => boolean;
  decisionsFor: (session: Session) => NativeToolDecisions;
  park: (session: Session, call: HostToolCall) => void;
  maybeParked: (session: Session, round: Round) => void;
  splitSteering: (session: Session, round: Round) => void;
  startSteering: (session: Session, round: Round) => void;
  propose: (
    session: Session,
    round: Round,
    call: HostToolCall,
    dispatchReady?: boolean,
  ) => boolean;
  delta: (
    session: Session,
    round: Round,
    msg: Message,
    index: number,
    change: ContentDelta,
  ) => void;
  traced: (
    session: Session,
    round: Round,
    event: ClaudeDriverEvent,
  ) => ClaudeDriverEvent;
  handle: (
    session: Session,
    event: ClaudeDriverEvent,
    replay?: boolean,
  ) => void;
  pump: (session: Session) => Promise<void>;
  open: (
    request: HostRoundRequest,
    next: SessionIdentity,
    resume: DriverSessionRequest["resume"],
  ) => Promise<Session>;
  acquireSession: (request: HostRoundRequest) => Promise<AcquiredSession>;
  acquire: (request: HostRoundRequest) => Promise<AcquiredSession>;
}
