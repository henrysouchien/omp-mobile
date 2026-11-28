import { useMemo } from "react";
import { StyleSheet, View } from "react-native";

import { useTheme } from "../ThemeProvider";
import { AppText } from "./AppText";
import { buildApprovalCardView } from "./questionCardModel";
import { Symbol } from "./Symbol";

export type ApprovalCardProps = {
  title: string;
  toolName?: string;
  /** OMP's reason / approval-mode text; each line renders as its own row. */
  reason?: string;
  detail?: string;
  /** Shown where T3 puts Allow/Deny; defaults to "Approve or deny in the terminal". */
  disabledReason?: string;
  testID?: string;
};

/**
 * OMP tool approval: T3 `PendingApprovalCard` layout (opaque r=20 card, "Approval needed" eyebrow, bold title, tool,
 * reason and detail lines). OMP offers no phone route for approvals, so the Allow/Deny row is replaced by the
 * terminal instruction; the card never renders buttons.
 */
export function ApprovalCard(props: ApprovalCardProps) {
  const { colors, space, radii } = useTheme();
  const view = useMemo(
    () =>
      buildApprovalCardView({
        title: props.title,
        ...(props.toolName !== undefined ? { toolName: props.toolName } : {}),
        ...(props.reason !== undefined ? { reason: props.reason } : {}),
        ...(props.detail !== undefined ? { detail: props.detail } : {}),
        ...(props.disabledReason !== undefined ? { disabledReason: props.disabledReason } : {}),
      }),
    [props.title, props.toolName, props.reason, props.detail, props.disabledReason],
  );
  return (
    <View
      testID={props.testID}
      style={[
        styles.card,
        {
          borderRadius: radii.requestCard,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface,
          padding: space[4],
          gap: space[2.5],
        },
      ]}
    >
      <AppText variant="micro" weight="bold" tone="secondary" style={styles.eyebrow}>
        {view.eyebrow}
      </AppText>
      <AppText variant="headline" weight="bold" accessibilityRole="header">
        {view.title}
      </AppText>
      {view.toolName ? (
        <AppText variant="footnote" tone="secondary" accessibilityLabel={`Tool ${view.toolName}`}>
          {"Tool "}
          <AppText variant="footnote" mono>
            {view.toolName}
          </AppText>
        </AppText>
      ) : null}
      {view.reasonLines.map((line, index) => (
        <AppText key={index} variant="footnote" tone="secondary">
          {line}
        </AppText>
      ))}
      {view.detail ? (
        <AppText variant="footnote" tone="secondary">
          {view.detail}
        </AppText>
      ) : null}
      <View testID={props.testID ? `${props.testID}-disabled-reason` : undefined} style={[styles.row, { gap: space[2] }]}>
        <Symbol name="terminal" size={14} tintColor={colors.warningFg} fallbackGlyph="›_" />
        <AppText variant="footnote" tone="warning" style={styles.fill}>
          {view.disabledReason}
        </AppText>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderCurve: "continuous" },
  row: { flexDirection: "row", alignItems: "center" },
  fill: { flex: 1, minWidth: 0 },
  eyebrow: { textTransform: "uppercase", letterSpacing: 1.1 },
});
