import React, { useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check } from "lucide-react-native";
import type { ConversationSummary, WorkTargetSelection } from "@nexus/client/types";
import { projectPickerRows } from "@nexus/client/projectNavigation";
import { BottomSheetModal } from "../../components/BottomSheetModal";
import { useI18n } from "../../i18n/I18nProvider";
import { useAuth } from "../../state/authStore";
import { useTheme } from "../../theme";
import { CONVERSATION_NAME_MAX_LENGTH } from "../../utils/conversationName";
import { useProjectWorkTargets, WorkTargetPicker } from "../worktrees/WorkTargetPicker";
import { validTarget } from "../worktrees/workTarget";
import { UnassignedDirectoryPicker } from "../worktrees/UnassignedDirectoryPicker";

/** Mount only while open so each opening starts with an empty name. */
export function NewConversationSheet({
  projects,
  initialProjectId,
  fixedUnassigned = false,
  onClose,
  onCreated
}: {
  projects: Array<{ id: string; name: string; path?: string | null }>;
  /** Set when opened from a project row; the project list is then omitted. */
  initialProjectId: string | null;
  fixedUnassigned?: boolean;
  onClose: () => void;
  onCreated: (conversation: ConversationSummary) => void;
}) {
  const { apiClient, activeProfile } = useAuth();
  const { theme } = useTheme();
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const { colors, radius } = theme;
  const [name, setName] = useState("");
  const [projectId, setProjectId] = useState(initialProjectId);
  const [projectSearch, setProjectSearch] = useState("");
  const [target,setTarget]=useState<WorkTargetSelection>({rootId:"primary"});
  const [cwd,setCwd]=useState<string|null>(null);
  const [browsing,setBrowsing]=useState(false);
  const rootsQuery=useProjectWorkTargets(projectId);
  const targetReady=!browsing&&(!projectId || (rootsQuery.isSuccess && validTarget(target,rootsQuery.data)));

  const trimmedName = name.trim();
  const createMutation = useMutation({
    mutationFn: (input: { title: string; projectId?: string; target?:WorkTargetSelection;cwd?:string }) => apiClient!.createConversation(input),
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: ["conversations", activeProfile?.serverId] });
      void queryClient.invalidateQueries({ queryKey: ["activity", activeProfile?.serverId] });
      onCreated(created);
    }
  });
  const canCreate = Boolean(apiClient && trimmedName) && targetReady && !createMutation.isPending;
  const submit = () => {
    if (canCreate) createMutation.mutate({ title: trimmedName, ...(projectId ? { projectId,target } : cwd?{cwd}:{}) });
  };
  const chooseProject=(id:string|null)=>{setProjectId(id);setTarget({rootId:"primary"});setBrowsing(false);};

  const fixedProject = initialProjectId ? projects.find((project) => project.id === initialProjectId) : undefined;
  const choices=projectPickerRows(projects);
  const selectedProject=choices.find(choice=>choice.key===projectId);
  const matchingChoices=choices.filter(choice=>choice.label.toLocaleLowerCase().includes(projectSearch.trim().toLocaleLowerCase()));

  return (
    <BottomSheetModal
      visible
      title={t("newConversation")}
      onClose={onClose}
      expanded={browsing||!fixedProject && !fixedUnassigned}
      footer={(
        <>
          {!fixedProject && selectedProject ? (
            <Text numberOfLines={1} style={{ color: colors.fg.secondary, fontSize: 13 }}>
              {`${t("conversationProject")}: ${selectedProject.label}`}
            </Text>
          ) : null}
          <Pressable
            disabled={!canCreate}
            onPress={submit}
            accessibilityRole="button"
            accessibilityState={{ disabled: !canCreate, busy: createMutation.isPending }}
            style={[
              styles.createBtn,
              { backgroundColor: canCreate ? colors.accent.solid : colors.bg.subtle, borderRadius: radius.pill }
            ]}
          >
            {createMutation.isPending ? (
              <ActivityIndicator color={colors.fg.secondary} />
            ) : (
              <Text style={{ color: canCreate ? colors.fg.onAccent : colors.fg.muted, fontWeight: "600", fontSize: 15 }}>
                {t("conversationCreate")}
              </Text>
            )}
          </Pressable>
        </>
      )}
    >
      <Text style={[styles.label, { color: colors.fg.secondary }]}>{t("conversationName")}</Text>
      <TextInput
        autoFocus={Boolean(fixedProject) || fixedUnassigned}
        value={name}
        onChangeText={setName}
        maxLength={CONVERSATION_NAME_MAX_LENGTH}
        placeholder={t("conversationNamePlaceholder")}
        placeholderTextColor={colors.fg.muted}
        accessibilityLabel={t("conversationName")}
        returnKeyType="done"
        onSubmitEditing={submit}
        style={[
          styles.input,
          {
            color: colors.fg.primary,
            borderColor: colors.border.default,
            backgroundColor: colors.bg.subtle,
            borderRadius: radius.md
          }
        ]}
      />

      {createMutation.error ? (
        <Text accessibilityRole="alert" style={{ color: colors.status.danger, fontSize: 13 }}>
          {`${t("conversationCreateFailed")}\n${createMutation.error.message}`}
        </Text>
      ) : null}

      <Text style={[styles.label, { color: colors.fg.secondary }]}>{t("conversationProject")}</Text>
      {fixedProject || fixedUnassigned ? (
        <Text style={{ color: colors.fg.primary, fontSize: 15 }}>{fixedProject?.name ?? t("otherConversations")}</Text>
      ) : (
        <View accessibilityRole="radiogroup">
          <Pressable onPress={()=>chooseProject(null)} accessibilityRole="radio" accessibilityState={{selected:projectId===null}}
            style={[styles.projectRow,{borderBottomColor:colors.border.subtle}]}>
            <Text style={{flex:1,color:colors.fg.primary,fontSize:15}}>{t("otherConversations")}</Text>
            {projectId===null?<Check size={18} color={colors.accent.text}/>:null}
          </Pressable>
          <TextInput
            value={projectSearch}
            onChangeText={setProjectSearch}
            placeholder={t("searchProjects")}
            placeholderTextColor={colors.fg.muted}
            accessibilityLabel={t("searchProjects")}
            autoCapitalize="none"
            autoCorrect={false}
            style={[styles.input, { color: colors.fg.primary, backgroundColor: colors.bg.subtle, borderColor: colors.border.default, borderRadius: radius.md, marginBottom: 8 }]}
          />
          {!matchingChoices.length ? (
            <Text style={{ color: colors.fg.secondary, paddingVertical: 12 }}>{t("noSearchResults")}</Text>
          ) : null}
          {matchingChoices.map(({project,label}) => {
            const selected = project.id === projectId;
            return (
              <Pressable
                key={project.id}
                onPress={() => chooseProject(project.id)}
                accessibilityRole="radio"
                accessibilityState={{ selected }}
                style={[styles.projectRow, { borderBottomColor: colors.border.subtle }]}
              >
                <Text
                  numberOfLines={1}
                  style={{ flex: 1, color: colors.fg.primary, fontSize: 15, fontWeight: selected ? "600" : "400" }}
                >
                  {label}
                </Text>
                {selected ? <Check size={18} color={colors.accent.text} /> : null}
              </Pressable>
            );
          })}
        </View>
      )}
      {projectId?<WorkTargetPicker query={rootsQuery} value={target} onChange={setTarget} disabled={createMutation.isPending}/>:
        <UnassignedDirectoryPicker key={JSON.stringify([activeProfile?.serverId,activeProfile?.deviceId])} value={cwd}
          onChange={setCwd} disabled={createMutation.isPending} onBrowsingChange={setBrowsing}/>}

    </BottomSheetModal>
  );
}

const styles = StyleSheet.create({
  label: {
    fontSize: 13,
    fontWeight: "600"
  },
  input: {
    minHeight: 48,
    borderWidth: 1,
    paddingHorizontal: 12,
    fontSize: 15
  },
  createBtn: {
    minHeight: 48,
    alignItems: "center",
    justifyContent: "center"
  },
  projectRow: {
    minHeight: 48,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth
  }
});
