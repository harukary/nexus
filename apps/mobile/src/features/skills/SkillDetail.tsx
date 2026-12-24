import React from "react";
import { StyleSheet, Text, View } from "react-native";
import type { FileSource, ProjectSkill, SharedSkill } from "@nexus/client/types";
import { useTheme } from "../../theme";
import { FilesViewerPane } from "../files/FilesViewerPane";
import {DeleteSkillButton,SkillPublicationSummary} from "./SkillPackageControls";

const SKILL_ENTRY = { kind: "file", path: "SKILL.md" } as const;

export function SkillDetail({ skill, source, backActive = true, onBack, mode }: {
  skill: ProjectSkill|SharedSkill;
  source: Extract<FileSource, { kind: "shared-skill" | "repository-skill" }>;
  backActive?: boolean;
  onBack: () => void;
  mode?: React.ReactNode;
}) {
  const { theme: { colors } } = useTheme();
  return <View style={{ flex: 1 }}>
    <View style={[styles.header, { borderColor: colors.border.subtle }]}>
      <View style={{flex:1,minWidth:0}}>
        <Text accessibilityRole="header" numberOfLines={2} style={[styles.title, { color: colors.fg.primary }]}>{skill.name}</Text>
        <Text style={{fontSize:12,color:colors.fg.secondary}}>{skill.origin==="common"?"Built-in · Read only":"installed" in skill&&skill.installed?"Installed · Read only":skill.origin==="user"?"User":"Repository"}{"sourcePath" in skill?" · "+skill.sourcePath:""}</Text>
      </View>
      {source.kind === "shared-skill" ? mode : null}
      {skill.origin!=="common"&&!("installed" in skill&&skill.installed)?<DeleteSkillButton
        location={source.kind==="shared-skill"?{kind:"shared"}:{kind:"repository",projectId:source.projectId,rootId:source.checkoutRootId}}
        name={skill.name} sourcePath={"sourcePath" in skill?skill.sourcePath:undefined} packageId={source.kind==="shared-skill"?source.packageId:skill.name} active={backActive} onDeleted={onBack}/>:null}
    </View>
    {"packageId" in skill?<SkillPublicationSummary skill={skill} active={backActive}/>:null}
    <FilesViewerPane source={source} sourceLabel={skill.name} initialLocation={SKILL_ENTRY} backActive={backActive} onBackFromRoot={onBack} />
  </View>;
}

const styles = StyleSheet.create({
  header: { minHeight: 52, flexDirection: "row", alignItems: "center", paddingHorizontal: 12, gap: 8, borderBottomWidth: StyleSheet.hairlineWidth },
  title: { minWidth: 0, fontSize: 17, fontWeight: "700" },
});
