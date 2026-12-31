import { nameRank } from "@nexus/client/composerCompletion";
import { type BackendKind } from "@nexus/client/types";
import { BackendIcon } from "../../components/BackendIcon";
import React, { useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, SectionList, StyleSheet, Text, TextInput, View } from "react-native";
import { ChevronRight, Search, type LucideIcon } from "lucide-react-native";
import { useI18n } from "../../i18n/I18nProvider";
import { useTheme } from "../../theme";

export function CatalogIconButton({icon:Icon,label,onPress,disabled=false,primary=false,busy=false,expanded}:{
  icon:LucideIcon;label:string;onPress:()=>void;disabled?:boolean;primary?:boolean;busy?:boolean;expanded?:boolean
}){
  const {theme:{colors,radius}}=useTheme();
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{disabled:disabled||busy,busy,expanded}}
    disabled={disabled||busy} onPress={onPress} style={({pressed})=>[styles.iconButton,{borderRadius:radius.sm,backgroundColor:pressed?colors.bg.pressed:"transparent"}]}>
    {busy?<ActivityIndicator size="small" color={colors.fg.secondary}/>:<Icon size={20} color={disabled?colors.fg.muted:primary?colors.accent.text:colors.fg.secondary}/>}
  </Pressable>;
}

export function DefinitionList<T extends {name:string;description?:string|null}>({
  sections, searchTerms, onOpen, renderMode, renderMeta, loading, error, retry, itemKey, searchLabel, emptyLabel, actions, refreshDisabled=false,
}: {
  searchTerms?: (item:T)=>string;
  sections: Array<{ title?: string; backend?: BackendKind; data: T[] }>;
  onOpen?: (skill: T) => void;
  renderMode?: (skill: T) => ReactNode;
  renderMeta?: (skill: T) => ReactNode;
  loading: boolean;
  error: boolean;
  retry: () => void|Promise<unknown>;
  itemKey?: (item:T)=>string;
  searchLabel?:string;
  emptyLabel?:string;
  actions?:ReactNode;
  refreshDisabled?:boolean;
}) {
  const { theme: { colors, radius } } = useTheme();
  const { t,locale } = useI18n();
  const [search, setSearch] = useState("");
  const [refreshing,setRefreshing]=useState(false);
  const refreshLock=useRef(false);
  async function refresh(){if(refreshLock.current||refreshDisabled)return;refreshLock.current=true;setRefreshing(true);try{await retry();}finally{refreshLock.current=false;setRefreshing(false);}}
  const needle = search.trim().toLowerCase();
  // Keep source headers with their rows, even when a later scope has a better match.
  const visibleSections = sections.flatMap(section => {
    const tiers = new Map<number, T[]>();
    for (const item of section.data) {
      const rank = nameRank(item.name, needle);
      if (rank === 4 && !item.description?.toLowerCase().includes(needle) && !searchTerms?.(item).toLowerCase().includes(needle)) continue;
      if (!tiers.has(rank)) tiers.set(rank, []);
      tiers.get(rank)!.push(item);
    }
    return Array.from(tiers, ([rank, data]) => ({ ...section, rank, data }));
  }).sort((a, b) => a.rank - b.rank);
  const text=(item:T)=><View style={styles.itemText}>
    <Text numberOfLines={1} style={{ color: colors.fg.primary, fontSize: 15, fontWeight: "600" }}>{item.name}</Text>
    {renderMeta?.(item)}
    {item.description ? <Text numberOfLines={2} style={{ color: colors.fg.secondary, fontSize: 12 }}>{item.description}</Text> : null}
  </View>;

  return <View style={styles.container}>
    <View style={styles.toolbar}>
      <View style={[styles.search, { backgroundColor: colors.bg.subtle, borderRadius: radius.sm }]}>
        <Search size={17} color={colors.fg.secondary} />
        <TextInput value={search} onChangeText={setSearch} placeholder={searchLabel??t("skillSearch")} accessibilityLabel={searchLabel??t("skillSearch")}
          placeholderTextColor={colors.fg.muted} autoCapitalize="none" autoCorrect={false}
          style={[styles.input, { color: colors.fg.primary }]} />
      </View>

      {actions}
    </View>
    {error&&visibleSections.length>0?<Text accessibilityLiveRegion="polite" style={{paddingHorizontal:16,paddingBottom:6,fontSize:12,color:colors.status.attention}}>{locale==="ja"?"更新できませんでした。最終取得値を表示中です。"+(refreshDisabled?"":"下に引いて再試行。"):"Refresh failed. Showing last known results."+(refreshDisabled?"":" Pull down to retry.")}</Text>:null}
    <SectionList
      style={{flex:1}}
      sections={visibleSections}
      keyExtractor={itemKey??(item => item.name)}
      keyboardShouldPersistTaps="handled"
      stickySectionHeadersEnabled
      removeClippedSubviews={false}
      refreshing={refreshing}
      onRefresh={refreshDisabled?undefined:()=>void refresh()}
      contentContainerStyle={{ paddingBottom: 24 }}
      renderSectionHeader={({ section }) => section.title
        ? <View style={[styles.headingWrap, { backgroundColor: colors.bg.canvas }]}>
            {section.backend?<View style={{marginRight:6}}><BackendIcon backend={section.backend} size={14} decorative/></View>:null}
            <Text accessibilityRole="header" style={[styles.heading, { color: colors.fg.secondary }]}>{section.title}</Text>
            <Text style={[styles.headingCount, { color: colors.fg.muted }]}>{section.data.length}</Text>
          </View>
        : <View style={{ height: 10 }} />}
      renderItem={({ item, index, section }) => {
        const first = index === 0;
        const last = index === section.data.length - 1;
        return <View style={[
          styles.row,
          {
            backgroundColor: colors.bg.subtle,
            borderColor: colors.border.subtle,
            borderLeftWidth: StyleSheet.hairlineWidth,
            borderRightWidth: StyleSheet.hairlineWidth,
            borderTopWidth: first ? StyleSheet.hairlineWidth : 0,
            borderBottomWidth: StyleSheet.hairlineWidth,
            borderTopLeftRadius: first ? radius.md : 0,
            borderTopRightRadius: first ? radius.md : 0,
            borderBottomLeftRadius: last ? radius.md : 0,
            borderBottomRightRadius: last ? radius.md : 0,
            marginBottom: last ? 6 : 0
          }
        ]}>
          {onOpen?<Pressable accessibilityRole="button" onPress={() => onOpen(item)}
            style={({ pressed }) => [styles.item, pressed && { backgroundColor: colors.bg.pressed }]}>
            {text(item)}
            {!renderMode?<ChevronRight size={16} color={colors.fg.muted}/>:null}
          </Pressable>:<View style={styles.item}>{text(item)}</View>}
          {renderMode?.(item)}
        </View>;
      }}
      ListEmptyComponent={loading ? <ActivityIndicator style={styles.empty} color={colors.fg.secondary} /> : error
        ? <Pressable accessibilityRole="button" disabled={refreshDisabled||refreshing} onPress={()=>void refresh()} style={styles.empty}>
          <Text style={{color:colors.status.danger}}>{t("loadFailed")}{refreshDisabled?"":" · "+t("retry")}</Text>
        </Pressable>
        : <Text style={[styles.empty, { color: colors.fg.secondary }]}>{needle ? t("noSearchResults") : emptyLabel??t("skillEmpty")}</Text>}
    />
  </View>;
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  toolbar:{flexDirection:"row",alignItems:"center",paddingHorizontal:12,paddingVertical:6,gap:4},
  search: {flex:1,minWidth:0,paddingHorizontal:10,flexDirection:"row",alignItems:"center",gap:7},
  input: { flex: 1, minWidth: 0, minHeight: 44, fontSize: 14 },
  iconButton:{width:44,height:44,alignItems:"center",justifyContent:"center",flexShrink:0},
  headingWrap: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 16, paddingTop: 18, paddingBottom: 7 },
  heading: { fontWeight: "700", fontSize: 11, letterSpacing: 0.6, textTransform: "uppercase" },
  headingCount: { fontSize: 11, fontVariant: ["tabular-nums"] },
  row: { flexDirection: "row", alignItems: "center", marginHorizontal: 12, paddingRight: 10, gap: 6, overflow: "hidden" },
  item: { flex: 1, minWidth:0, flexDirection: "row", alignItems: "center", gap: 8, minHeight: 56, paddingLeft: 14, paddingRight: 6, paddingVertical: 10 },
  itemText:{flex:1,minWidth:0,gap:4},
  empty: { padding: 16 },
});
