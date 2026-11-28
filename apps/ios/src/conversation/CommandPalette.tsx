import { Pressable, ScrollView, StyleSheet, View } from "react-native";

import type { OmpHostCommand } from "@omp-mobile/contracts";
import { AppText, GlassSurface, Symbol, useTheme } from "@omp-mobile/native-ui";

/** T3 `ComposerCommandPopover`: popover corner radius and the list's `max-h-[180px]`. */
const POPOVER_RADIUS = 16;
const LIST_MAX_HEIGHT = 180;

/**
 * Host commands whose name starts with the query of a `/name` the draft opens with (`detectComposerTrigger`'s
 * `command` trigger, typed up to the cursor). Without that trigger (arguments typed past a space, a draft that is not a
 * command, a ranged selection) the caller passes nothing and the palette stays out of the way.
 */
export function matchingCommands(commands: readonly OmpHostCommand[], query: string): OmpHostCommand[] {
  const prefix = query.toLowerCase();
  return commands.filter((command) => command.name.toLowerCase().startsWith(prefix));
}

/**
 * Slash commands OMP registered beyond its builtins (extensions, custom, MCP prompts, command files), listed above
 * the composer while a `/name` is typed. T3's composer command popover (`ComposerCommandPopover.tsx`): a glass card
 * with a "COMMANDS" header and single-line rows (terminal glyph, name, muted description) between hairlines, 7 pt
 * above the composer's field (the dock's own top padding). A tap fills `/name ` for arguments; sending goes through
 * `omp.prompt` like any prompt.
 */
export function CommandPalette({
  commands,
  onPick,
}: {
  readonly commands: readonly OmpHostCommand[];
  readonly onPick: (name: string) => void;
}) {
  const theme = useTheme();
  const { colors, space, layout } = theme;
  if (commands.length === 0) return null;
  return (
    <View style={{ paddingHorizontal: layout.gutterPhone }}>
      {/* The blur-free glass fallback's frosted fill keeps rows legible over the transcript. */}
      <GlassSurface
        radius={POPOVER_RADIUS}
        accessibilityRole="menu"
        accessibilityLabel="OMP commands"
        style={styles.surface}
      >
        <AppText
          variant="micro"
          weight="bold"
          tone="muted"
          accessibilityRole="header"
          style={[styles.header, { paddingHorizontal: space[4], paddingTop: space[3], paddingBottom: space[1] }]}
        >
          Commands
        </AppText>
        <ScrollView
          style={{ maxHeight: LIST_MAX_HEIGHT }}
          keyboardShouldPersistTaps="always"
          showsVerticalScrollIndicator={false}
        >
          {commands.map((command, index) => (
            <Pressable
              key={command.name}
              accessibilityRole="button"
              accessibilityLabel={`Command /${command.name}${command.description ? `, ${command.description}` : ""}`}
              onPress={() => onPick(command.name)}
              style={({ pressed }) => [
                styles.row,
                {
                  minHeight: layout.hit,
                  gap: space[3],
                  paddingHorizontal: space[4],
                  paddingVertical: space[2.5],
                  borderColor: colors.border,
                  borderBottomWidth: index === commands.length - 1 ? 0 : StyleSheet.hairlineWidth,
                  opacity: pressed ? theme.motion.pressedOpacity : 1,
                },
              ]}
            >
              <Symbol name="terminal" size={14} tintColor={colors.iconMuted} />
              <AppText variant="body" weight="medium" numberOfLines={1} style={styles.name}>
                {`/${command.name}`}
              </AppText>
              {command.description ? (
                <AppText variant="caption" tone="muted" numberOfLines={1} style={styles.description}>
                  {command.description}
                </AppText>
              ) : null}
            </Pressable>
          ))}
        </ScrollView>
      </GlassSurface>
    </View>
  );
}

const styles = StyleSheet.create({
  surface: { overflow: "hidden" },
  header: { textTransform: "uppercase", letterSpacing: 0.8 },
  row: { flexDirection: "row", alignItems: "center" },
  name: { flexShrink: 0, maxWidth: "70%" },
  description: { flex: 1, minWidth: 0 },
});
