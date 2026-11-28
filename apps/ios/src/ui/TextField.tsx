import { StyleSheet, TextInput, View, type TextInputProps } from "react-native";

import { AppText, useTheme } from "@omp-mobile/native-ui";

export interface TextFieldProps extends Omit<TextInputProps, "style" | "accessibilityLabel"> {
  readonly label: string;
  /** Muted helper line under the input. */
  readonly hint?: string;
  readonly mono?: boolean;
}

/** Labeled form input: uppercase micro label over a 14pt-radius field (T3 connection form). */
export function TextField({ label, hint, mono = false, ...inputProps }: TextFieldProps) {
  const theme = useTheme();
  const { colors, space } = theme;
  return (
    <View style={{ gap: space[1.5] }}>
      <AppText
        variant="micro"
        weight="bold"
        tone="muted"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={styles.label}
      >
        {label}
      </AppText>
      <TextInput
        {...inputProps}
        accessibilityLabel={label}
        placeholderTextColor={colors.placeholder}
        selectionColor={colors.focus}
        cursorColor={colors.focus}
        keyboardAppearance={theme.scheme}
        style={[
          styles.input,
          {
            backgroundColor: colors.inputBackground,
            borderColor: colors.inputBorder,
            color: colors.text,
            fontFamily: mono ? theme.fonts.mono : theme.fonts.sans,
            fontSize: theme.type.body.fontSize,
            paddingHorizontal: space[4],
            paddingVertical: space[3.5],
          },
        ]}
      />
      {hint ? (
        <AppText variant="caption" tone="muted">
          {hint}
        </AppText>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  label: { textTransform: "uppercase", letterSpacing: 0.8 },
  input: { borderRadius: 14, borderCurve: "continuous", borderWidth: StyleSheet.hairlineWidth },
});
