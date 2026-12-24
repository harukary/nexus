import React, { useState } from "react";
import { ActivityIndicator, Alert, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { NexusApiError } from "@nexus/client/client";
import type { ProjectSummary } from "@nexus/client/types";
import { BottomSheetModal } from "../../components/BottomSheetModal";
import { ProjectIcon } from "../../components/ProjectIcon";
import { URL_INPUT_PROPS } from "../../components/keyboard";
import { useI18n } from "../../i18n/I18nProvider";
import { useAuth } from "../../state/authStore";
import { useTheme } from "../../theme";
import { ProjectFolderPicker } from "../project-add/ProjectFolderPicker";
import { ProjectAddButton } from "../project-add/ProjectAddControls";
import { useProjectAddCopy } from "../project-add/projectAddCopy";
import { projectErrorMessageKey } from "../../utils/projectErrors";
import { ProjectIconPicker } from "./ProjectIconPicker";

const PROJECT_NAME_MAX_LENGTH = 128;

/** Edits one registered project. Mount only while open. */
export function ProjectSheet({
  project,
  allowedRoots,
  onClose
}: {
  project: ProjectSummary;
  allowedRoots: string[];
  onClose: () => void;
}) {
  const { apiClient, activeProfile } = useAuth();
  const { theme } = useTheme();
  const { t, locale } = useI18n();
  const L = (ja: string, en: string) => (locale === "ja" ? ja : en);
  const copy = useProjectAddCopy();
  const [browsing, setBrowsing] = useState(false);
  const [pickingIcon, setPickingIcon] = useState(false);
  const queryClient = useQueryClient();
  const { colors, radius } = theme;

  const primaryRootId = project.roots.find((r) => r.isPrimary)?.rootId ?? project.roots[0]?.rootId ?? null;
  const initialPath = project.path ?? "";
  const initialIconPath = project.iconPath ?? null;
  const [path, setPath] = useState(initialPath);
  const [name, setName] = useState(project.name);
  const [iconPath, setIconPath] = useState<string | null>(initialIconPath);
  const trimmedPath = path.trim();
  const trimmedName = name.trim();

  const pathEditable = allowedRoots.length > 0 && project.conversationCount === 0;
  const pathChanged = pathEditable && trimmedPath !== initialPath;
  const nameChanged = trimmedName !== project.name;
  const iconChanged = iconPath !== initialIconPath;

  const refresh = () => {
    for (const key of ["projects", "conversations", "activity"]) {
      void queryClient.invalidateQueries({ queryKey: [key, activeProfile?.serverId] });
    }
    // File and Git queries are keyed by project ID, which survives a path change.
    queryClient.removeQueries({ predicate: (query) => query.queryKey[1] === activeProfile?.serverId && query.queryKey[2] === project.id });
  };

  const saveMutation = useMutation({
    mutationFn: async () => {
      await apiClient!.updateProject(project.id, {
        ...(nameChanged ? { name: trimmedName } : {}),
        ...(pathChanged ? { path: trimmedPath } : {}),
        ...(iconChanged ? { iconPath } : {})
      });
    },
    onSuccess: () => {
      refresh();
      onClose();
    }
  });
  const deleteMutation = useMutation({
    mutationFn: (projectId: string) => apiClient!.deleteProject(projectId),
    onSuccess: () => {
      refresh();
      onClose();
    }
  });

  const pending = saveMutation.isPending || deleteMutation.isPending;
  const canSave = Boolean(apiClient && !pending && trimmedName && (nameChanged || iconChanged || (pathChanged && trimmedPath)));
  const submit = () => {
    if (!canSave) return;
    deleteMutation.reset();
    saveMutation.mutate();
  };
  const confirmDelete = (projectId: string) => {
    Alert.alert(t("projectDelete"), t("projectDeleteBody"), [
      { text: t("cancel"), style: "cancel" },
      {
        text: t("projectDeleteConfirm"),
        style: "destructive",
        onPress: () => {
          saveMutation.reset();
          deleteMutation.mutate(projectId);
        }
      }
    ]);
  };

  const error = saveMutation.error ?? deleteMutation.error;
  const errorKey = projectErrorMessageKey(error instanceof NexusApiError ? error.code : undefined);

  const inputStyle = [
    styles.input,
    {
      color: colors.fg.primary,
      borderColor: colors.border.default,
      backgroundColor: colors.bg.subtle,
      borderRadius: radius.md
    }
  ];
  const hint =
    project.conversationCount > 0
      ? t("projectPathLocked", { count: project.conversationCount })
      : allowedRoots.length > 0
        ? t("projectPathHint", { roots: allowedRoots.join(", ") })
        : t("projectPathNoRoots");

  if (browsing && apiClient && activeProfile) {
    return (
      <BottomSheetModal visible title={copy("chooseFolder")} onClose={() => setBrowsing(false)} expanded>
        <ProjectFolderPicker client={apiClient} serverId={activeProfile.serverId} deviceId={activeProfile.deviceId}
          initialPath={trimmedPath || undefined} allowManual
          onSelect={({ path: selected }) => { setPath(selected); setBrowsing(false); }} />
      </BottomSheetModal>
    );
  }

  if (pickingIcon && apiClient && activeProfile && primaryRootId) {
    return (
      <BottomSheetModal visible title={L("アイコンを選択", "Choose icon")} onClose={() => setPickingIcon(false)} expanded>
        <ProjectIconPicker
          client={apiClient}
          serverId={activeProfile.serverId}
          projectId={project.id}
          rootId={primaryRootId}
          initialPath={iconPath}
          onSelect={(selected) => {
            setIconPath(selected);
            setPickingIcon(false);
          }}
        />
      </BottomSheetModal>
    );
  }

  return (
    <BottomSheetModal visible title={t("projectEdit")} onClose={onClose}>
      <Text style={[styles.label, { color: colors.fg.secondary }]}>{t("projectPath")}</Text>
      {pathEditable ? (
        <TextInput
          {...URL_INPUT_PROPS}
          value={path}
          onChangeText={setPath}
          maxLength={2048}
          placeholder={t("projectPathHidden")}
          placeholderTextColor={colors.fg.muted}
          accessibilityLabel={t("projectPath")}
          returnKeyType="done"
          onSubmitEditing={submit}
          style={inputStyle}
        />
      ) : (
        <Text selectable style={{ color: colors.fg.primary, fontSize: 15 }}>
          {project.path ?? t("projectPathHidden")}
        </Text>
      )}
      {pathEditable && apiClient ? <ProjectAddButton label={copy("chooseFolder")} secondary
        disabled={pending} onPress={() => setBrowsing(true)} /> : null}
      <Text style={{ color: colors.fg.secondary, fontSize: 13 }}>{hint}</Text>

      <Text style={[styles.label, { color: colors.fg.secondary }]}>{t("projectName")}</Text>
      <TextInput
        value={name}
        onChangeText={setName}
        maxLength={PROJECT_NAME_MAX_LENGTH}
        placeholderTextColor={colors.fg.muted}
        accessibilityLabel={t("projectName")}
        returnKeyType="done"
        onSubmitEditing={submit}
        style={inputStyle}
      />

      {primaryRootId && apiClient && activeProfile ? (
        <View style={{ gap: 8 }}>
          <Text style={[styles.label, { color: colors.fg.secondary }]}>{L("アイコン", "Icon")}</Text>
          <View style={styles.iconRow}>
            <ProjectIcon
              client={apiClient}
              scope={{ serverId: activeProfile.serverId, deviceId: activeProfile.deviceId }}
              projectId={project.id}
              rootId={primaryRootId}
              iconPath={iconPath}
              size={28}
            />
            <Text numberOfLines={1} style={{ flex: 1, color: iconPath ? colors.fg.primary : colors.fg.muted, fontSize: 13 }}>
              {iconPath ?? L("未設定", "None")}
            </Text>
            <Pressable
              disabled={pending}
              onPress={() => setPickingIcon(true)}
              accessibilityRole="button"
              style={[styles.inlineBtn, { borderColor: colors.border.default, borderRadius: radius.sm }]}
            >
              <Text style={{ color: colors.fg.primary, fontSize: 13, fontWeight: "500" }}>
                {L("選択", "Choose")}
              </Text>
            </Pressable>
            {iconPath ? (
              <Pressable
                disabled={pending}
                onPress={() => setIconPath(null)}
                accessibilityRole="button"
                style={[styles.inlineBtn, { borderColor: colors.border.subtle, borderRadius: radius.sm }]}
              >
                <Text style={{ color: colors.fg.secondary, fontSize: 13 }}>
                  {L("解除", "Clear")}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}

      {error ? (
        <Text accessibilityRole="alert" style={{ color: colors.status.danger, fontSize: 13 }}>
          {errorKey ? t(errorKey) : error instanceof NexusApiError && error.statusCode === 404 ? t("projectApiUnavailable") : error.message}
        </Text>
      ) : null}

      <Pressable
        disabled={!canSave}
        onPress={submit}
        accessibilityRole="button"
        accessibilityState={{ disabled: !canSave, busy: saveMutation.isPending }}
        style={[
          styles.button,
          { backgroundColor: canSave ? colors.accent.solid : colors.bg.subtle, borderRadius: radius.pill }
        ]}
      >
        {saveMutation.isPending ? (
          <ActivityIndicator color={colors.fg.secondary} />
        ) : (
          <Text style={{ color: canSave ? colors.fg.onAccent : colors.fg.muted, fontWeight: "600", fontSize: 15 }}>
            {t("projectSave")}
          </Text>
        )}
      </Pressable>

      <Pressable
        disabled={pending}
        onPress={() => confirmDelete(project.id)}
        accessibilityRole="button"
        accessibilityState={{ disabled: pending, busy: deleteMutation.isPending }}
        style={styles.button}
      >
        {deleteMutation.isPending ? (
          <ActivityIndicator color={colors.fg.secondary} />
        ) : (
          <Text style={{ color: colors.status.danger, fontWeight: "600", fontSize: 15 }}>{t("projectDelete")}</Text>
        )}
      </Pressable>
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
  button: {
    minHeight: 48,
    alignItems: "center",
    justifyContent: "center"
  },
  iconRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: 40
  },
  inlineBtn: {
    minHeight: 36,
    paddingHorizontal: 12,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center"
  }
});
