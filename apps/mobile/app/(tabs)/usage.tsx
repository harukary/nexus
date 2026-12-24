import React from "react";
import { TabHeader } from "../../src/features/tabs/TabHeader";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { UsageScreen } from "../../src/features/tabs/UsageScreen";
import { useTheme } from "../../src/theme";

export default function UsageTabRoute() {
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.bg.chrome, paddingTop: insets.top }}>
      <TabHeader title="Providers"/>
      <UsageScreen />
    </View>
  );
}
