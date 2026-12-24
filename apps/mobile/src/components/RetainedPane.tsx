import React,{type ReactNode} from "react";
import {StyleSheet,View,type StyleProp,type ViewStyle} from "react-native";

/**
 * Siblings share one bounded, position:relative flex viewport. Visibility
 * belongs to this native wrapper, never the ScrollView: on Android a
 * RefreshControl wraps the scroll view and splits its layout styles.
 * Keep the native scroll viewport mounted and sized across tab changes.
 */
export function RetainedPane({active,children,style}:{active:boolean;children:ReactNode;style?:StyleProp<ViewStyle>}){
  return <View collapsable={false} style={[StyleSheet.absoluteFill,style,{opacity:active?1:0}]}
    pointerEvents={active?"auto":"none"} accessibilityElementsHidden={!active}
    importantForAccessibility={active?"auto":"no-hide-descendants"}>
    {children}
  </View>;
}
