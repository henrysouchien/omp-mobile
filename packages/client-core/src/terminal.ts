import {
  type ClientMessage,
  type Grid,
  type RequestResult,
  RequestResultCode,
  type Scope,
  type TerminalOutput,
  TerminalInputMaxBase64,
  type TerminalStaleRejected,
  type TerminalStatusMsg,
} from "@omp-mobile/contracts";
import { utf8ToBase64 } from "./encoding";
import { ClientError } from "./errors";
import type { TerminalAttachment, TerminalAttachmentState, TerminalAttachOptions } from "./types";

/** What the terminal registry needs from the client: the socket, ids and fencing hints. */
export interface TerminalChannel {
  isReady(): boolean;
  send(msg: ClientMessage): boolean;
  nextOperationId(): string;
  scope(): Scope | null;
  /** Generation from the last terminal list, used when the caller does not fence the attach itself. */
  knownGeneration(terminalId: string): string | undefined;
  /** The companion answered a `terminal.detach`: the terminal's attached-client count has changed. */
  detached(): void;
}

/** Statuses after which this attachment carries no more output. */
const endsAttachment: Record<TerminalStatusMsg["status"], boolean> = {
  discovered: false,
  creating: false,
  attached: false,
  detached: true,
  exited: true,
  terminated: true,
  unavailable: true,
};

class Attachment implements TerminalAttachment {
  readonly terminalId: string;
  generation: string;
  state: TerminalAttachmentState = "suspended";
  attachOperationId: string | null = null;
  /** `detach()` ran before the generation was known: detach as soon as the status names it. */
  detachWhenKnown = false;
  private lastSeq = -1;
  private readonly opts: TerminalAttachOptions;
  private readonly registry: TerminalRegistry;
  private grid: Grid | undefined;

  constructor(registry: TerminalRegistry, terminalId: string, generation: string, opts: TerminalAttachOptions) {
    this.registry = registry;
    this.terminalId = terminalId;
    this.generation = generation;
    this.opts = opts;
    this.grid = opts.grid;
  }

  get isLive(): boolean {
    return this.state === "attaching" || this.state === "attached" || this.state === "suspended";
  }

  setState(state: TerminalAttachmentState): void {
    if (this.state === state) return;
    this.state = state;
    this.opts.onState?.(state);
    this.releaseIfDone();
  }

  /** A non-live attachment with no deferred detach carries nothing more: the registry lets go of it. */
  private releaseIfDone(): void {
    if (!this.isLive && !this.detachWhenKnown) this.registry.release(this);
  }

  /** (Re)sends `terminal.attach`; output sequence numbering restarts per attachment. */
  sendAttach(): void {
    const channel = this.registry.channel;
    const scope = channel.scope();
    if (!channel.isReady() || !scope) {
      this.setState("suspended");
      return;
    }
    this.attachOperationId = channel.nextOperationId();
    this.lastSeq = -1;
    this.setState("attaching");
    const sent = channel.send({
      t: "terminal.attach",
      clientOperationId: this.attachOperationId,
      scope,
      terminalId: this.terminalId,
      ...(this.generation ? { expectedGeneration: this.generation } : {}),
      readOnly: this.opts.readOnly,
      ...(this.grid ? { grid: this.grid } : {}),
    });
    if (!sent) this.setState("suspended");
  }

  handleStatus(msg: TerminalStatusMsg): void {
    if (this.state === "detached" && this.detachWhenKnown) {
      this.detachWhenKnown = false;
      this.generation = msg.generation;
      this.registry.sendDetach(this.terminalId, this.generation);
      this.releaseIfDone();
      return;
    }
    if (!this.isLive) return;
    if (this.generation && msg.generation !== this.generation) return;
    this.generation = msg.generation;
    if (msg.grid) this.grid = msg.grid;
    if (msg.status === "attached") this.setState("attached");
    else if (endsAttachment[msg.status]) this.setState("detached");
    this.opts.onStatus(msg);
  }

  handleOutput(msg: TerminalOutput): void {
    if (this.state !== "attached" && this.state !== "attaching") return;
    if (!this.generation) this.generation = msg.generation;
    if (msg.generation !== this.generation) return;
    if (msg.seq <= this.lastSeq) return;
    this.lastSeq = msg.seq;
    this.opts.onOutput(msg.bytes);
  }

  handleStale(msg: TerminalStaleRejected): void {
    if (!this.isLive) return;
    this.setState("stale");
    this.opts.onStale?.(msg);
  }

  handleRejected(result: RequestResult): void {
    if (!this.isLive) return;
    this.setState(result.code === RequestResultCode.staleGeneration ? "stale" : "rejected");
    this.opts.onRejected?.(result);
  }

  input(text: string): void {
    if (this.state !== "attached") {
      throw new ClientError("client.terminal-not-attached", `terminal input refused: attachment is ${this.state}`);
    }
    if (this.opts.readOnly) throw new ClientError("client.read-only", "terminal input refused: read-only attachment");
    if (text.length === 0) return;
    const bytes = utf8ToBase64(text);
    if (bytes.length > TerminalInputMaxBase64) throw new ClientError("client.input-too-large", "terminal input exceeds 1 MiB");
    const channel = this.registry.channel;
    const sent = channel.send({
      t: "terminal.input",
      clientOperationId: channel.nextOperationId(),
      terminalId: this.terminalId,
      generation: this.generation,
      bytes,
    });
    if (!sent) throw new ClientError("client.not-connected", "terminal input refused: not connected");
  }

  resize(grid: { cols: number; rows: number }, role: "viewer-fit" | "active-controller"): void {
    this.grid = grid;
    if (this.state !== "attached") return;
    const channel = this.registry.channel;
    channel.send({
      t: "terminal.resize",
      clientOperationId: channel.nextOperationId(),
      terminalId: this.terminalId,
      generation: this.generation,
      grid,
      role,
    });
  }

  detach(): void {
    if (!this.isLive) return;
    const wasOnWire = this.state === "attaching" || this.state === "attached";
    // Set before the state change so the registry keeps the entry until the status names the generation.
    if (wasOnWire && !this.generation) this.detachWhenKnown = true;
    this.setState("detached");
    if (wasOnWire && this.generation) this.registry.sendDetach(this.terminalId, this.generation);
  }

  /** Socket lost: nothing is queued; the attachment re-attaches after reconnect, or ends. */
  dropped(willReconnect: boolean): void {
    this.detachWhenKnown = false;
    if (this.isLive) this.setState(willReconnect ? "suspended" : "detached");
    else this.releaseIfDone();
  }
}

/** Owns every terminal attachment of one client; routes terminal frames by terminal id and generation. */
export class TerminalRegistry {
  readonly channel: TerminalChannel;
  private readonly byTerminal = new Map<string, Attachment>();
  /** Operation ids of `terminal.detach` requests awaiting their answer. */
  private readonly detaches = new Set<string>();

  constructor(channel: TerminalChannel) {
    this.channel = channel;
  }

  attach(terminalId: string, opts: TerminalAttachOptions): TerminalAttachment {
    this.byTerminal.get(terminalId)?.detach();
    const generation = opts.expectedGeneration ?? this.channel.knownGeneration(terminalId) ?? "";
    const attachment = new Attachment(this, terminalId, generation, opts);
    this.byTerminal.set(terminalId, attachment);
    attachment.sendAttach();
    return attachment;
  }

  handleOutput(msg: TerminalOutput): void {
    this.byTerminal.get(msg.terminalId)?.handleOutput(msg);
  }

  handleStatus(msg: TerminalStatusMsg): void {
    this.byTerminal.get(msg.terminalId)?.handleStatus(msg);
  }

  handleStale(msg: TerminalStaleRejected): void {
    // A detach fenced out as stale: the attachment it named is gone either way.
    if (this.detaches.delete(msg.clientOperationId)) {
      this.channel.detached();
      return;
    }
    const attachment = this.byTerminal.get(msg.terminalId);
    if (!attachment) return;
    if (msg.clientOperationId === attachment.attachOperationId || msg.generation === attachment.generation) {
      attachment.handleStale(msg);
    }
  }

  /** Routes the answer to an attach or detach request; returns true when it belonged to one. */
  handleResult(result: RequestResult): boolean {
    if (this.detaches.delete(result.clientOperationId)) {
      this.channel.detached();
      return true;
    }
    for (const attachment of this.byTerminal.values()) {
      if (attachment.attachOperationId === result.clientOperationId) {
        if (result.outcome === "rejected") attachment.handleRejected(result);
        return true;
      }
    }
    return false;
  }

  /** Sends `terminal.detach`; its answer triggers {@link TerminalChannel.detached}. */
  sendDetach(terminalId: string, generation: string): void {
    const clientOperationId = this.channel.nextOperationId();
    if (this.channel.send({ t: "terminal.detach", clientOperationId, terminalId, generation })) {
      this.detaches.add(clientOperationId);
    }
  }

  dropped(willReconnect: boolean): void {
    // Unanswered detaches died with the socket; the companion drops those attachments itself.
    this.detaches.clear();
    for (const attachment of this.byTerminal.values()) attachment.dropped(willReconnect);
  }

  /** After `connection.ready`: re-attach suspended attachments, fenced on their last generation. */
  resume(): void {
    for (const attachment of this.byTerminal.values()) {
      if (attachment.state === "suspended") attachment.sendAttach();
    }
  }

  detachAll(): void {
    for (const attachment of this.byTerminal.values()) attachment.detach();
    this.byTerminal.clear();
  }

  /** Whether an attachment for `terminalId` is still held (live, or awaiting its deferred detach). */
  has(terminalId: string): boolean {
    return this.byTerminal.has(terminalId);
  }

  /** Forgets an attachment that stopped being live, unless a newer attach already replaced it. */
  release(attachment: Attachment): void {
    if (this.byTerminal.get(attachment.terminalId) === attachment) this.byTerminal.delete(attachment.terminalId);
  }
}
