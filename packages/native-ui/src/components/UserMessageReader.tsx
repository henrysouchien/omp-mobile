import { useMemo, useState } from "react";
import { FlatList, Modal, Pressable, StyleSheet, View } from "react-native";

import { useTheme } from "../ThemeProvider";
import { AppText } from "./AppText";
import { copyToClipboard } from "./CodeBlock";
import { SelectableText } from "./SelectableText";
import { userMessageChunkDisplay, userMessageChunks } from "./userMessageText";

/** Mounted only while open: full text never enters the feed's native text layout. */
export function UserMessageReader({ text, onClose }: { readonly text: string; readonly onClose: () => void }) {
  const theme = useTheme();
  const chunks = useMemo(() => userMessageChunks(text), [text]);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  return (
    <Modal visible animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <View style={[styles.reader, { backgroundColor: theme.colors.canvas }]} accessibilityViewIsModal>
        <View style={styles.header}>
          <AppText weight="bold" accessibilityRole="header">Full message</AppText>
          <Pressable accessibilityRole="button" accessibilityLabel="Close full message" onPress={onClose} hitSlop={8} style={styles.button}>
            <AppText tone="primary">Close full message</AppText>
          </Pressable>
        </View>
        {copyToClipboard ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Copy full message"
            onPress={() => {
              setCopyFailed(false);
              void copyToClipboard!(text).then(() => setCopied(true), () => setCopyFailed(true));
            }}
            style={styles.copy}
          >
            <AppText tone="primary" accessibilityLiveRegion="polite">
              {copyFailed ? "Copy failed. Try again" : copied ? "Copied full message" : "Copy full message"}
            </AppText>
          </Pressable>
        ) : null}
        <FlatList
          style={styles.list}
          data={chunks}
          keyExtractor={(_, index) => String(index)}
          initialNumToRender={4}
          maxToRenderPerBatch={4}
          windowSize={5}
          contentContainerStyle={styles.content}
          renderItem={({ item }) => <SelectableText style={{ color: theme.colors.text }}>{userMessageChunkDisplay(item)}</SelectableText>}
        />
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  reader: { flex: 1, paddingTop: 24, paddingBottom: 24 },
  header: { paddingHorizontal: 16, flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap" },
  button: { minHeight: 44, justifyContent: "center" },
  copy: { paddingHorizontal: 16, minHeight: 44, justifyContent: "center" },
  list: { flex: 1 },
  content: { paddingHorizontal: 16, paddingBottom: 24 },
});
