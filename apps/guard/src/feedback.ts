import * as Haptics from "expo-haptics";
import { Platform } from "react-native";

/**
 * Every action gives feedback (§5.1): vibration now; a short sound is added in Phase 3 with the
 * bundled audio clips. Haptics are a no-op on web.
 */
export const feedback = {
  tap() {
    if (Platform.OS !== "web") void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
  },
  success() {
    if (Platform.OS !== "web")
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
  },
  error() {
    if (Platform.OS !== "web")
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
  },
};
