import { Alert } from "react-native";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";

/** Puts `text` on the clipboard with a light tap; says so when the write is refused (silence reads as success). */
export async function copyText(text: string): Promise<boolean> {
  try {
    await Clipboard.setStringAsync(text);
  } catch {
    Alert.alert("Could not copy", "Try again.");
    return false;
  }
  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
  return true;
}
