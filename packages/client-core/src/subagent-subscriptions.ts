import {
  type ClientMessage,
  KnownCapabilityIds,
  type OmpSubagentTranscriptTarget,
  OmpSubagentTranscriptTarget as TargetSchema,
  type RequestResult,
  type Scope,
  type ServerMessage,
} from "@omp-mobile/contracts";
import { companionSupport } from "./capabilities";
import { ClientError, PROTOCOL_MISMATCH } from "./errors";
import {
  beginSubagentObservation,
  emptySubagentObservation,
  markSubagentStale,
  reduceSubagentSnapshot,
  reduceSubagentStatus,
  subagentTranscriptKey,
} from "./subagent-observation";
import type { ClientState, SubagentObservationState } from "./types";

interface Subscription {
  refs: number;
  target: OmpSubagentTranscriptTarget;
  observationId: string;
  operationId: string | null;
  ended: boolean;
}

interface Options {
  isReady(): boolean;
  scope(): Scope | null;
  send(message: ClientMessage): void;
  nextOperationId(): string;
  getState(): ClientState;
  update(fn: (state: ClientState) => ClientState): void;
}

/** Child subscriptions share the client's socket but never its host-generation keyed state or refs. */
export class SubagentSubscriptions {
  private readonly subs = new Map<string, Subscription>();

  constructor(private readonly opts: Options) {}

  private set(key: string, fn: (state: SubagentObservationState) => SubagentObservationState): void {
    this.opts.update((state) => {
      const prev = state.subagentObservations[key];
      if (!prev) return state;
      const next = fn(prev);
      return next === prev ? state : { ...state, subagentObservations: { ...state.subagentObservations, [key]: next } };
    });
  }

  observe(target: OmpSubagentTranscriptTarget): () => void {
    // Parsing also captures an immutable-by-convention copy instead of retaining a screen's mutable params.
    const parsed = TargetSchema.safeParse(target);
    if (!parsed.success) throw new ClientError("invalid-request", "invalid child transcript target");
    target = parsed.data;
    const key = subagentTranscriptKey(target);
    let sub = this.subs.get(key);
    if (sub) {
      sub.refs += 1;
      if (sub.ended) this.subscribe(key, sub);
    } else {
      sub = { refs: 1, target, observationId: this.opts.nextOperationId(), operationId: null, ended: false };
      this.subs.set(key, sub);
      const observationId = sub.observationId;
      this.opts.update((state) => ({
        ...state,
        subagentObservations: {
          ...state.subagentObservations,
          [key]: state.subagentObservations[key]
            ? beginSubagentObservation(state.subagentObservations[key], observationId)
            : emptySubagentObservation(target, observationId),
        },
      }));
      this.subscribe(key, sub);
    }
    const owned = sub;
    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      // An old screen's cleanup cannot release a new principal's observation of the same target.
      if (this.subs.get(key) !== owned) return;
      owned.refs -= 1;
      if (owned.refs > 0) return;
      this.unsubscribe(owned);
      this.subs.delete(key);
      this.set(key, markSubagentStale);
    };
  }

  private unsubscribe(sub: Subscription): void {
    if (sub.operationId !== null && this.opts.isReady()) {
      this.opts.send({ t: "omp.subagent-transcript.unsubscribe", clientOperationId: this.opts.nextOperationId(), observationId: sub.observationId });
    }
    sub.operationId = null;
  }

  private subscribe(key: string, sub: Subscription): void {
    sub.ended = false;
    const scope = this.opts.scope();
    if (!scope || !this.opts.isReady()) return;
    // onReady resumes retained refs before screens can release them after a capability downgrade.
    if (companionSupport(this.opts.getState().connection, KnownCapabilityIds.ompObserveSubagentTranscript).support !== "supported") return;
    this.unsubscribe(sub);
    sub.observationId = this.opts.nextOperationId();
    sub.operationId = this.opts.nextOperationId();
    sub.ended = false;
    this.set(key, (prev) => beginSubagentObservation(prev, sub.observationId));
    this.opts.send({
      t: "omp.subagent-transcript.subscribe", clientOperationId: sub.operationId,
      scope, observationId: sub.observationId, target: sub.target,
    });
  }

  resume(): void {
    for (const [key, sub] of this.subs) if (!sub.ended) this.subscribe(key, sub);
  }

  dropped(): void {
    for (const sub of this.subs.values()) sub.operationId = null;
    this.opts.update((state) => ({
      ...state,
      subagentObservations: Object.fromEntries(Object.entries(state.subagentObservations).map(([key, value]) => [key, markSubagentStale(value)])),
    }));
  }

  clear(): void {
    this.subs.clear();
    this.opts.update((state) => ({ ...state, subagentObservations: {} }));
  }

  handleResult(result: RequestResult): boolean {
    for (const [key, sub] of this.subs) {
      if (sub.operationId !== result.clientOperationId) continue;
      if (result.outcome === "rejected" || result.outcome === "unknown") {
        sub.ended = true;
        this.set(key, (prev) => ({
          ...prev, stale: true,
          status: { state: "unavailable", code: result.code ?? result.outcome, ...(result.detail === undefined ? {} : { detail: result.detail }) },
        }));
      }
      return true;
    }
    return false;
  }

  /** Returns true for every child frame, even one with no active subscriber: never fall through to main. */
  handleMessage(msg: ServerMessage): boolean {
    if (msg.t !== "app.snapshot" && msg.t !== "app.event" && msg.t !== "app.resync-required") return false;
    if (msg.cursor.scope !== "omp.subagent-transcript") return false;
    const currentScope = this.opts.scope();
    if (!currentScope || msg.scope.product !== currentScope.product || msg.scope.environment !== currentScope.environment ||
      msg.scope.principal !== currentScope.principal) return true;
    for (const [key, sub] of this.subs) {
      if (sub.ended || sub.operationId === null) continue;
      if (msg.t === "app.snapshot") {
        if (!msg.bodies.some((body) => body.ns === "omp.subagent-transcript" && body.observationId === sub.observationId)) continue;
        this.set(key, (prev) => reduceSubagentSnapshot(prev, msg));
      } else if (msg.t === "app.event") {
        if (msg.body.ns !== "omp.subagent-transcript-status" || msg.body.observationId !== sub.observationId) continue;
        this.set(key, (prev) => reduceSubagentStatus(prev, msg));
      } else {
        const prev = this.opts.getState().subagentObservations[key];
        if (prev?.cursor?.generation !== msg.cursor.generation) continue;
        this.set(key, markSubagentStale);
        this.subscribe(key, sub);
      }
    }
    return true;
  }

  invalidFrame(frame: { generation: string | null; observationIds?: string[]; issue: string }): void {
    for (const [key, sub] of this.subs) {
      if (sub.ended || sub.operationId === null) continue;
      const current = this.opts.getState().subagentObservations[key];
      if (!frame.observationIds?.includes(sub.observationId) && (frame.generation === null || current?.cursor?.generation !== frame.generation)) continue;
      this.set(key, (prev) => ({ ...prev, stale: true, status: { state: "incomplete", code: PROTOCOL_MISMATCH, detail: frame.issue } }));
    }
  }
}
