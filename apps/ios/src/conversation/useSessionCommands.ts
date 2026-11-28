import { useCallback, useMemo } from "react";
import { ActionSheetIOS, Alert } from "react-native";

import { operationSupport } from "@omp-mobile/client-core";
import { OmpThinkingLevel, type OmpHostSummary, type OmpTypedCommand } from "@omp-mobile/contracts";
import type { ColorScheme } from "@omp-mobile/native-ui";

import { useClient } from "../client/ClientProvider";
import { describeOutcome, errorMessage, outcomeNeedsReading, unsupportedMessage } from "../client/presentation";

const NAME_MAX = 200;
const COMPACT_INSTRUCTIONS_MAX = 4000;

/** The ⋯ menu's typed OMP session commands (`omp.command`); each explains itself when this OMP cannot take it. */
export interface SessionCommands {
  readonly rename: () => void;
  readonly thinking: () => void;
  readonly model: () => void;
  readonly compact: () => void;
}

/**
 * OMP's `/rename`, `/thinking`, `/model` and `/compact` as structured phone actions: a native prompt, action sheet
 * or the model picker sheet collects the value, `client.omp.command` sends it, and the outcome is the screen's usual
 * status line (the model sheet reports its own).
 */
export function useSessionCommands({
  host,
  hostGeneration,
  logicalSessionId,
  currentName,
  scheme,
  showToast,
  openModelPicker,
}: {
  readonly host: OmpHostSummary | null;
  readonly hostGeneration: string;
  readonly logicalSessionId: string | null;
  /** The session's current name, prefilled in the rename prompt. */
  readonly currentName: string | undefined;
  readonly scheme: ColorScheme;
  /** `problem`: a refusal or failure, held longer so its reason can be read. */
  readonly showToast: (text: string, problem?: boolean) => void;
  /** Opens the model sheet (`ModelPickerSheet`): the host's catalog fetched on demand, else a typed `/model` spec. */
  readonly openModelPicker: () => void;
}): SessionCommands {
  const client = useClient();

  /** False (after saying why) when this OMP host does not take typed commands from the phone. */
  const available = useCallback(
    (what: string) => {
      const support = operationSupport(host, "omp.command");
      if (support.support === "supported") return true;
      Alert.alert(
        `${what} unavailable`,
        unsupportedMessage(support, "This OMP host cannot take session commands from the phone."),
      );
      return false;
    },
    [host],
  );

  const run = useCallback(
    (command: OmpTypedCommand) => {
      client.omp.command(hostGeneration, command, logicalSessionId ?? undefined).then(
        (result) => showToast(describeOutcome(`command-${command.op}`, result), outcomeNeedsReading(result)),
        (cause: unknown) => showToast(`Not sent: ${errorMessage(cause)}`, true),
      );
    },
    [client, hostGeneration, logicalSessionId, showToast],
  );

  const rename = useCallback(() => {
    if (!available("Renaming")) return;
    Alert.prompt(
      "Rename session",
      "The name OMP shows for this session, as /rename sets it.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Rename",
          onPress: (value?: string) => {
            const name = value?.trim() ?? "";
            if (name.length === 0) return;
            if (name.length > NAME_MAX) {
              showToast(`Not renamed: names are at most ${NAME_MAX} characters`, true);
              return;
            }
            run({ op: "rename", name });
          },
        },
      ],
      "plain-text",
      currentName ?? "",
      undefined,
      { userInterfaceStyle: scheme },
    );
  }, [available, run, showToast, currentName, scheme]);

  const thinking = useCallback(() => {
    if (!available("Thinking level")) return;
    // The bridge lists what OMP accepts for the current model; without that list, every level OMP knows (it
    // validates the choice and answers `command-failed` with its reason).
    const levels: readonly OmpThinkingLevel[] =
      host && host.thinkingLevels.length > 0 ? host.thinkingLevels : OmpThinkingLevel.options;
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title: "Thinking level",
        message: host?.thinkingLevel ? `Now: ${host.thinkingLevel}` : undefined,
        options: [...levels, "Cancel"],
        cancelButtonIndex: levels.length,
        userInterfaceStyle: scheme,
      },
      (index) => {
        const level = levels[index];
        if (level !== undefined) run({ op: "thinking", level });
      },
    );
  }, [available, host, run, scheme]);

  const model = useCallback(() => {
    if (!available("Switching models")) return;
    openModelPicker();
  }, [available, openModelPicker]);

  const compact = useCallback(() => {
    if (!available("Compacting")) return;
    Alert.prompt(
      "Compact context?",
      "OMP summarizes the conversation so far to free context, as /compact does. Optionally say what the summary should keep.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Compact",
          onPress: (value?: string) => {
            const instructions = value?.trim() ?? "";
            if (instructions.length > COMPACT_INSTRUCTIONS_MAX) {
              showToast(`Not compacted: instructions are at most ${COMPACT_INSTRUCTIONS_MAX} characters`, true);
              return;
            }
            run(instructions.length > 0 ? { op: "compact", instructions } : { op: "compact" });
          },
        },
      ],
      "plain-text",
      "",
      undefined,
      { userInterfaceStyle: scheme },
    );
  }, [available, run, showToast, scheme]);

  return useMemo(() => ({ rename, thinking, model, compact }), [rename, thinking, model, compact]);
}
