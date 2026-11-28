import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { ActivityIndicator, Alert, SectionList, StyleSheet, TextInput, View } from "react-native";

import type { OmpHostModel } from "@omp-mobile/contracts";
import { AppText, SectionLabel, SessionRow, Symbol, useTheme } from "@omp-mobile/native-ui";

import { useClient } from "../client/ClientProvider";
import { describeOutcome, errorMessage, modelSections, modelTitle, type ModelSection } from "../client/presentation";
import { useClientState } from "../client/useClientState";
import type { ScreenProps } from "../navigation/types";
import { HeaderTextButton, PillButton } from "../ui/Buttons";

/** What the sheet knows of the host's catalog: it is fetched when the sheet opens (the host summary carries none). */
type Catalog =
  | { readonly kind: "loading" }
  | { readonly kind: "failed"; readonly message: string }
  | { readonly kind: "loaded"; readonly models: readonly OmpHostModel[] };

/**
 * OMP's `/model` from the ⋯ menu: every model OMP can switch to, fetched from the companion when the sheet
 * opens (`client.hostModels`), searchable and grouped by provider, with the current model marked and listed first.
 * A tap sends `omp.command` `{ op: 'model' }`; like the switch-session sheet it closes once OMP took it and explains
 * a refusal in an alert. When the catalog cannot be fetched or is empty, a model can still be typed the way OMP's
 * `/model` takes it.
 */
export function ModelPickerSheet({ navigation, route }: ScreenProps<"ModelPicker">) {
  const { hostGeneration } = route.params;
  const theme = useTheme();
  const { colors, space } = theme;
  const client = useClient();
  const observation = useClientState((s) => s.observations[hostGeneration]);
  const listedHost = useClientState((s) => s.hosts.items.find((h) => h.hostGeneration === hostGeneration) ?? null);
  const host = observation?.host ?? listedHost;
  const logicalSessionId = observation?.logicalSessionId ?? host?.logicalSessionId;
  const [query, setQuery] = useState("");
  const [switching, setSwitching] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<Catalog>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const current = host?.model;
  const models = catalog.kind === "loaded" ? catalog.models : [];
  const sections = useMemo(() => modelSections(models, current, query), [models, current, query]);

  useEffect(() => {
    let active = true;
    setCatalog({ kind: "loading" });
    client.hostModels(hostGeneration).then(
      (list) => {
        if (active) setCatalog({ kind: "loaded", models: list });
      },
      (cause: unknown) => {
        if (active) setCatalog({ kind: "failed", message: errorMessage(cause) });
      },
    );
    return () => {
      active = false;
    };
  }, [client, hostGeneration, attempt]);

  useLayoutEffect(() => {
    navigation.setOptions({
      gestureEnabled: !switching,
      headerRight: () =>
        switching ? null : <HeaderTextButton label="Cancel" onPress={() => navigation.goBack()} />,
    });
  }, [navigation, switching]);

  const pick = useCallback(
    async (model: OmpHostModel) => {
      if (model.id === current) {
        navigation.goBack();
        return;
      }
      setSwitching(modelTitle(model));
      try {
        const result = await client.omp.command(hostGeneration, { op: "model", model: model.id }, logicalSessionId);
        if (result.outcome === "rejected" || result.outcome === "unknown") {
          Alert.alert("Model not switched", describeOutcome("command-model", result));
        } else {
          navigation.goBack();
        }
      } catch (cause) {
        Alert.alert("Model not switched", errorMessage(cause));
      } finally {
        setSwitching(null);
      }
    },
    [client, current, hostGeneration, logicalSessionId, navigation],
  );

  /** A model as OMP's `/model` accepts it, for a host whose catalog is unavailable. */
  const enterSpec = useCallback(() => {
    Alert.prompt(
      "Switch model",
      `${current ? `Now: ${current}\n` : ""}A model as OMP's /model accepts it, e.g. provider/model-id.`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Switch",
          onPress: (value?: string) => {
            const spec = value?.trim() ?? "";
            if (spec.length > 0) void pick({ id: spec });
          },
        },
      ],
      "plain-text",
      "",
      undefined,
      { userInterfaceStyle: theme.scheme },
    );
  }, [current, pick, theme.scheme]);

  if (switching) {
    return (
      <View style={[styles.center, { backgroundColor: colors.canvas, gap: space[3] }]}>
        <ActivityIndicator color={colors.iconMuted} />
        <AppText variant="body" weight="medium">
          Switching model…
        </AppText>
        <AppText variant="footnote" tone="muted">
          {switching}
        </AppText>
      </View>
    );
  }

  if (catalog.kind === "loading") {
    return (
      <View style={[styles.center, { backgroundColor: colors.canvas, gap: space[3] }]}>
        <ActivityIndicator color={colors.iconMuted} />
        <AppText variant="footnote" tone="muted">
          Loading models…
        </AppText>
      </View>
    );
  }

  if (catalog.kind === "failed" || catalog.models.length === 0) {
    return (
      <View style={[styles.center, { backgroundColor: colors.canvas, gap: space[3] }]}>
        <AppText variant="body" weight="medium">
          {catalog.kind === "failed" ? "Couldn't load models" : "No models listed"}
        </AppText>
        <AppText variant="footnote" tone="muted" style={styles.message} selectable>
          {catalog.kind === "failed" ? catalog.message : "This OMP listed no models."}
        </AppText>
        {catalog.kind === "failed" ? <PillButton label="Retry" onPress={() => setAttempt((n) => n + 1)} /> : null}
        <PillButton label="Enter a model name" kind="secondary" onPress={enterSpec} />
      </View>
    );
  }

  return (
    <SectionList<OmpHostModel, ModelSection>
      sections={sections}
      keyExtractor={(model) => model.id}
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      stickySectionHeadersEnabled={false}
      style={{ backgroundColor: colors.canvas }}
      contentContainerStyle={{ paddingBottom: space[8] }}
      ListHeaderComponent={
        <View style={{ paddingHorizontal: space[5], paddingTop: space[3], gap: space[2] }}>
          {current ? (
            <AppText variant="caption" tone="muted" numberOfLines={1}>
              {`Now: ${current}`}
            </AppText>
          ) : null}
          <View
            style={[
              styles.search,
              {
                backgroundColor: colors.inputBackground,
                borderColor: colors.inputBorder,
                paddingHorizontal: space[3.5],
                gap: space[2],
              },
            ]}
          >
            <Symbol name="magnifyingglass" size={15} tintColor={colors.iconMuted} />
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder="Search models"
              accessibilityLabel="Search models"
              placeholderTextColor={colors.placeholder}
              selectionColor={colors.focus}
              cursorColor={colors.focus}
              keyboardAppearance={theme.scheme}
              autoCapitalize="none"
              autoCorrect={false}
              clearButtonMode="while-editing"
              returnKeyType="search"
              style={[
                styles.searchInput,
                { color: colors.text, fontFamily: theme.fonts.sans, fontSize: theme.type.body.fontSize, paddingVertical: space[3] },
              ]}
            />
          </View>
        </View>
      }
      renderSectionHeader={({ section }) => <SectionLabel title={section.provider} />}
      renderItem={({ item, index, section }) => {
        const title = modelTitle(item);
        const isCurrent = item.id === current;
        return (
          <SessionRow
            title={title}
            subtitle={item.id === title ? undefined : item.id}
            selected={isCurrent}
            divider={index < section.data.length - 1}
            trailing={isCurrent ? <Symbol name="checkmark" size={15} weight="semibold" tintColor={colors.focus} /> : null}
            onPress={() => void pick(item)}
            accessibilityLabel={`${title}${item.id === title ? "" : `, ${item.id}`}${isCurrent ? ", current model" : ""}`}
          />
        );
      }}
      ListEmptyComponent={
        <AppText variant="footnote" tone="muted" style={{ paddingHorizontal: space[5], paddingVertical: space[4] }}>
          {`No models match “${query.trim()}”.`}
        </AppText>
      }
    />
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, justifyContent: "center", alignItems: "center", padding: 24 },
  message: { textAlign: "center" },
  search: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: 14,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
  },
  searchInput: { flex: 1 },
});
