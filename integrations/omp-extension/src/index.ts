import { homedir } from "node:os";
import { join } from "node:path";
import { isBelowOmpFloor, ompFloorMessage } from "@omp-mobile/contracts";
import { createAskOverride, probeAskSurfaces, type AskOverride } from "./ask-tool";
import { BridgeHost, resolveTmuxLocation } from "./host";
import { createBridgeLog, type HostLogger } from "./log";
import {
  probeCommandSurfaces,
  type OmpAgentSession,
  type OmpExtensionApi,
  type OmpExtensionContext,
  type SelfCheck,
} from "./omp-api";

/**
 * OMP Mobile bridge: an OMP extension factory (`(api) => void`, loader.ts:51-54) that exposes the live
 * main session to the OMP Mobile companion over `$OMP_MOBILE_HOME/hosts/<hostGeneration>.sock`
 * (docs/PROTOCOL.md). Hooks and the `ask` override tool are registered here; the live session is resolved at
 * `session_start`, where the self-check runs and the override is activated on the main agent so phone answers can
 * settle its questions.
 *
 * Headless hosts (`ctx.hasUI === false`, e.g. `omp --print`) and non-main agents (sub-agents, advisors)
 * are skipped; headless hosts register when `OMP_MOBILE_BRIDGE_HEADLESS=1`.
 *
 * An OMP older than `OMP_MIN_VERSION` gets nothing: no hook, no tool, no socket, and one line in the bridge log and
 * OMP's own saying why.
 *
 * Isolation: observation hooks catch and log failures to `$OMP_MOBILE_HOME/hosts/bridge-<pid>.log`; a failed start
 * leaves no socket and no registration. Any failure while registering hooks is caught and logged as
 * `extension setup failed`. The bridge registers no `tool_call` hook: it never refuses or alters a tool call.
 */
export default function ompMobileBridge(api: OmpExtensionApi): void {
  const home = process.env.OMP_MOBILE_HOME || join(homedir(), ".omp-mobile");
  const logger = createBridgeLog(home, (line) => api.pi?.logger?.warn?.(`omp-mobile-bridge: ${line}`));
  try {
    register(api, home, logger);
  } catch (error) {
    logger.warn("omp-mobile-bridge: extension setup failed", error);
  }
}

/** OMP runs this factory again for every sub-agent; the floor line is written once per process. */
let floorReported = false;

function register(api: OmpExtensionApi, home: string, logger: HostLogger): void {
  let host: BridgeHost | undefined;
  let ask: AskOverride | undefined;
  const ompVersion = api.pi.VERSION || "unknown";
  if (isBelowOmpFloor(ompVersion)) {
    if (!floorReported) logger.warn(`omp-mobile-bridge: ${ompFloorMessage(ompVersion)}. The bridge is off in this OMP.`);
    floorReported = true;
    return;
  }
  // Registered inactive in every agent (OMP rebinds factories in subagents); `activate` checks the main session's
  // surfaces and ownership. Above the floor, OMP's version is diagnostic, not a reason to disable a compatible ask.
  try {
    ask = createAskOverride(
      api,
      {
        // The host sees asks through `tool_execution_*` and settles them with `ask.answer` / `ask.cancel`.
        onPending: () => {},
        onSettled: () => {},
      },
      { logger },
    );
    if (!api.registerTool) throw new Error("this OMP cannot register extension tools");
    api.registerTool(ask.definition);
  } catch (error) {
    ask = undefined;
    logger.warn("omp-mobile-bridge: ask override unavailable; questions stay terminal-only", error);
  }
  let lastSelfCheck = "";

  /**
   * Every surface the answer and command lanes rely on, probed on this session; capabilities follow the result, not
   * version. Logged as `self-check <json>` whenever it changes (the integration test reads it).
   */
  const selfCheck = (ctx: OmpExtensionContext, session: OmpAgentSession): SelfCheck => {
    const check: SelfCheck = {
      ompVersion,
      ask: probeAskSurfaces(api, session),
      command: probeCommandSurfaces(api, session),
      askRegistered: ask !== undefined,
      // Always called: it also releases ownership a previous session held.
      askOwned: ask?.activate(ctx, api) ?? false,
    };
    const line = JSON.stringify(check);
    if (line !== lastSelfCheck) logger.warn(`omp-mobile-bridge: self-check ${line}`);
    lastSelfCheck = line;
    return check;
  };

  const resolveSession = (ctx: OmpExtensionContext): OmpAgentSession | undefined => {
    if (ctx.agent.kind !== "main") return undefined;
    if (!ctx.hasUI && process.env.OMP_MOBILE_BRIDGE_HEADLESS !== "1") return undefined;
    // Fail closed: a missing global registry or a session that is not this context's runtime is not ours.
    const session = api.pi.AgentRegistry?.global?.().get(ctx.agent.id)?.session;
    if (!session || session.isDisposed || session.sessionManager !== ctx.sessionManager) return undefined;
    return session;
  };

  const guarded =
    (name: string, handler: (event: unknown, ctx: OmpExtensionContext) => void) =>
    (event: unknown, ctx: OmpExtensionContext): void => {
      try {
        handler(event, ctx);
      } catch (error) {
        logger.warn(`omp-mobile-bridge: ${name} failed`, error);
      }
    };

  api.on(
    "session_start",
    guarded("session_start", (_event, ctx) => {
      const registry = api.pi.AgentRegistry?.global?.();
      const session = resolveSession(ctx);
      if (!registry || !session) return;
      const check = selfCheck(ctx, session);
      if (host) {
        host.rebind(session);
        host.setSelfCheck(check);
        return;
      }
      const next = new BridgeHost({
        session,
        registry,
        agentId: ctx.agent.id,
        home,
        ompVersion,
        fallbackCwd: ctx.cwd || process.cwd(),
        logger,
        tmux: resolveTmuxLocation(),
        api,
        ask,
        selfCheck: check,
      });
      try {
        next.start();
      } catch (error) {
        // OMP keeps running without the bridge: no socket, no registration.
        next.stop();
        logger.warn("omp-mobile-bridge: start failed; bridge disabled for this OMP", error);
        return;
      }
      host = next;
      logger.warn(`omp-mobile-bridge: started ${next.hostGeneration} on ${next.socketPath}`);
    }),
  );

  for (const name of ["session_switch", "session_branch", "session_tree"]) {
    api.on(name, guarded(name, () => host?.onSessionChanged()));
  }
  api.on("session_compact", guarded("session_compact", () => host?.onCompacted()));
  for (const name of ["tool_approval_requested", "tool_approval_resolved"]) {
    api.on(name, guarded(name, (event) => host?.onHook(name, event)));
  }
  // Subagent progress keeps flowing on OMP's bus after a background `task` call returned (and after the run
  // that spawned it ended), when no `tool_execution_update` reaches session subscribers anymore.
  for (const channel of ["task:subagent:progress", "task:subagent:lifecycle"]) {
    api.events?.on(channel, (data) => {
      try {
        host?.onBusFrame(channel, data);
      } catch (error) {
        logger.warn(`omp-mobile-bridge: ${channel} failed`, error);
      }
    });
  }
  api.on(
    "session_shutdown",
    guarded("session_shutdown", () => {
      const current = host;
      host = undefined;
      current?.stop();
    }),
  );
}
