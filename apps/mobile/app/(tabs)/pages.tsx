import React from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { TabHeader } from "../../src/features/tabs/TabHeader";
import { PagesScreen } from "../../src/features/pages/PagesScreen";
import { useTheme } from "../../src/theme";

export default function PagesTabRoute() {
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  return <View style={{ flex: 1, backgroundColor: theme.colors.bg.chrome, paddingTop: insets.top }}>
    <TabHeader title="Pages" />
    <PagesScreen />
  </View>;
}
