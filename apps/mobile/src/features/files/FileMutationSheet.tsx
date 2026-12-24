import React, { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Alert, Pressable, StyleSheet, Text, TextInput } from "react-native";
import * as Clipboard from "expo-clipboard";
import * as DocumentPicker from "expo-document-picker";
import { File, FileMode } from "expo-file-system";
import { bytesToBase64, type NexusApiClient } from "@nexus/client/client";
import type { FileEditContent, FileEntry, FileMutation, FileWriteCapabilities, WritableFileSource } from "@nexus/client/types";
import { BottomSheetModal } from "../../components/BottomSheetModal";
import { useI18n } from "../../i18n/I18nProvider";
import { MONO_FONT_FAMILY, useTheme } from "../../theme";
import { applyEditorChange, editorText } from "@nexus/client/fileEditing";
import { fileMutationOutcome } from "./fileMutationState";

export interface FileMutationTarget {
  directory: string;
  write: FileWriteCapabilities;
  entry?: FileEntry;
}

export function FileMutationSheet({ target, source, client, onClose, onChanged }: {
  target: FileMutationTarget;
  source: WritableFileSource;
  client: NexusApiClient;
  onClose: () => void;
  onChanged: (operation?: FileMutation) => void;
}) {
  const { t, locale } = useI18n();
  const L = (ja: string, en: string) => locale === "ja" ? ja : en;
  const { theme: { colors, radius } } = useTheme();
  const [action, setAction] = useState<FileMutation["action"] | null>(null);
  const [name, setName] = useState("");
  const [upload, setUpload] = useState<DocumentPicker.DocumentPickerAsset | null>(null);
  const [original, setOriginal] = useState<FileEditContent | null>(null);
  const [draft, setDraft] = useState("");
  const [latest, setLatest] = useState<FileEditContent | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [blocked, setBlocked] = useState(false);
  const running = useRef(false);
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);

  const { entry, directory, write } = target;
  const info = write.entries.find(item => item.path === entry?.path);
  const join = (leaf: string) => directory ? directory + "/" + leaf : leaf;
  const labels = {
    "create-file": L("新規ファイル", "New file"),
    "create-directory": L("新規フォルダ", "New folder"),
    save: L("テキストを編集", "Edit text"),
    move: L("名前を変更 / 移動", "Rename / Move"),
    duplicate: L("複製", "Duplicate"),
    trash: L("ゴミ箱に移動", "Move to Trash"),
    upload: L("アップロード", "Upload"),
  };
  const isEditor = action === "save";
  const dirty = original !== null && draft !== original.text;
  const pathLabel = entry?.path ?? (directory || "/");
  const close = () => {
    if (running.current) return;
    if (!dirty) { onClose(); return; }
    Alert.alert(L("下書きを破棄しますか？", "Discard draft?"), undefined, [
      { text: L("編集を続ける", "Keep editing"), style: "cancel" },
      { text: L("破棄", "Discard"), style: "destructive", onPress: onClose },
    ]);
  };

  const run = async (work: () => Promise<void>) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (cause) {
      if (active.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      running.current = false;
      if (active.current) setBusy(false);
    }
  };

  const readHostText = () => void run(async () => {
    if (!entry) return;
    const result = await client.readEditableFile(source, entry.path, write.rootToken);
    if (!active.current) return;
    if (original) setLatest(result);
    else { setOriginal(result); setDraft(result.text); }
  });

  const choose = (next: FileMutation["action"]) => {
    setAction(next);
    setError(null);
    setName(next === "move" ? entry?.path ?? "" : "");
    if (next === "save") readHostText();
  };

  const chooseUpload = () => void run(async () => {
    const result = await DocumentPicker.getDocumentAsync({ copyToCacheDirectory: true });
    if (result.canceled || !active.current) return;
    const selected = result.assets[0];
    if (!selected) return;
    setUpload(null);
    if ((selected.size ?? 0) > write.maxUploadBytes) {
      throw new Error(L("アップロードできるのは 1 ファイル 5 MiB までです。", "Uploads are limited to 5 MiB per file."));
    }
    setUpload(selected);
    setName(selected.name);
  });

  const submit = () => void run(async () => {
    if (blocked || !action) return;
    if (action !== "move" && ["create-file", "create-directory", "duplicate", "upload"].includes(action) &&
        (!name.length || name.includes("/"))) {
      throw new Error(L("名前を1つ入力してください。", "Enter a single name."));
    }
    let operation: FileMutation;
    switch (action) {
      case "save":
        if (!entry || !original || !dirty) return;
        operation = { action, path: entry.path, revision: original.revision, text: draft };
        break;
      case "upload": {
        if (!upload) return;
        const file = new File(upload.uri);
        const size = file.size;
        if (!file.exists || size > write.maxUploadBytes) {
          throw new Error(L("ファイルを確認できないか、5 MiB を超えています。", "The file is unavailable or exceeds 5 MiB."));
        }
        const bytes = new Uint8Array(size);
        const handle = file.open(FileMode.ReadOnly);
        try {
          let offset = 0;
          while (offset < bytes.length) {
            const chunk = await handle.readBytes(bytes.length - offset);
            if (!chunk.length) break;
            bytes.set(chunk, offset);
            offset += chunk.length;
          }
          if (offset !== bytes.length || (await handle.readBytes(1)).length) {
            throw new Error(L("読み込み中にファイルのサイズが変わりました。", "The file size changed while reading it."));
          }
        } finally { handle.close(); }
        operation = { action, path: join(name), contentBase64: bytesToBase64(bytes) };
        break;
      }
      case "move":
      case "duplicate":
        if (!entry || !info) return;
        operation = { action, path: entry.path, revision: info.revision, destination: action === "move" ? name : join(name) };
        break;
      case "trash":
        if (!entry || !info) return;
        operation = { action, path: entry.path, revision: info.revision };
        break;
      default:
        operation = { action, path: join(name) };
    }
    if (!active.current) return;
    try {
      const result=await client.mutateFile(source, write.rootToken, operation);
      if(result.context&&!result.context.published)Alert.alert(
        L("保存済み・公開失敗","Saved · Publication failed"),
        L("正本は保存されました。ContextのPublishで公開だけを再試行できます。","The source was saved. Use Publish in Context to retry publication without repeating the file edit.")
      );
      else if(result.context&&Object.values(result.context.runtime).some(state=>state.status==="failed"))Alert.alert(
        L("公開済み・再読み込み未確認","Published · Reload unconfirmed"),
        L("生成ファイルは公開済みです。一部の実行環境で再読み込みを確認できませんでした。","Generated files were published. A runtime catalog reload could not be confirmed.")
      );
    } catch (cause) {
      const outcome = fileMutationOutcome(cause);
      if (outcome !== "rejected") {
        onChanged();
        if (!active.current) return;
        setBlocked(true);
        setError(outcome === "uncertain"
          ? L("操作結果を確認できませんでした。ホストの現在の状態を確認してください。", "The result is uncertain. Check the current state on the host.")
          : L("ホストの内容が変わりました。現在の内容を確認してください。", "The host entry changed. Review its current state."));
        if (operation.action === "save") {
          const current = await client.readEditableFile(source, operation.path, write.rootToken).catch(() => null);
          if (active.current && current) setLatest(current);
        }
        return;
      }
      throw cause;
    }
    onChanged(operation);
    if (active.current) onClose();
  });

  const button = (label: string, onPress: () => void, disabled = busy, danger = false) => (
    <Pressable key={label} accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled} onPress={onPress}
      style={({ pressed }) => [styles.button, { backgroundColor: pressed ? colors.bg.pressed : colors.bg.subtle, borderRadius: radius.sm, opacity: disabled ? 0.45 : 1 }]}>
      <Text style={{ color: danger ? colors.status.danger : colors.accent.text, fontWeight: "600" }}>{label}</Text>
    </Pressable>
  );
  const submitLabel = action === "save" ? L("保存", "Save") : action ? labels[action] : "";
  const formDisabled = !action || busy || blocked || (isEditor ? !dirty :
    action === "trash" ? false : !name || (action === "upload" && !upload) || (action === "move" && name === entry?.path));
  const identityFile=(source.kind==="repository-skill"||source.kind==="shared-skill")&&entry?.path==="SKILL.md";
  const choices: FileMutation["action"][] = identityFile ? (info?.edit?["save"]:[]) : entry
    ? [...(info?.edit ? ["save" as const] : []), ...(write.move ? ["move" as const] : []),
      ...(entry.kind === "file" ? ["duplicate" as const] : []), ...(write.trash ? ["trash" as const] : [])]
    : ["create-file", "create-directory", "upload"];
  const inputStyle = [styles.input, { color: colors.fg.primary, borderColor: colors.border.default, backgroundColor: colors.bg.canvas, borderRadius: radius.sm }];

  return (
    <BottomSheetModal visible expanded={isEditor} title={action ? labels[action] : entry ? L("項目の操作", "Item actions") : L("フォルダの操作", "Folder actions")}
      onClose={close} footer={action && (original || !isEditor) ? button(submitLabel, submit, formDisabled, action === "trash") : undefined}>
      <Text selectable style={{ color: colors.fg.secondary }}>{pathLabel}</Text>
      {!action ? choices.map(choice => button(labels[choice], () => choose(choice))) : null}
      {isEditor && original ? (
        <TextInput accessibilityLabel={L("ファイルのテキスト", "File text")} multiline editable={!busy}
          autoCorrect={false} autoCapitalize="none" value={editorText(draft)}
          onChangeText={next => setDraft(raw => applyEditorChange(raw, next))}
          style={[inputStyle, styles.editor]} />
      ) : isEditor && !busy ? button(t("retry"), readHostText) : null}
      {action === "trash" ? <Text style={{ color: colors.fg.primary }}>{L(
        "この項目をホストのゴミ箱に移動します。フォルダの場合は中身も移動します。",
        "This moves the item and any folder contents to the host’s Trash."
      )}</Text> : null}
      {action === "upload" ? button(upload?.name ?? L("端末のファイルを選択", "Choose device file"), chooseUpload, busy || blocked) : null}
      {action && !isEditor && action !== "trash" && (action !== "upload" || upload) ? <>
        <Text style={{ color: colors.fg.secondary }}>{action === "move" ? L("ルートからの移動先パス", "Destination path from root") : L("名前", "Name")}</Text>
        <TextInput accessibilityLabel={action === "move" ? L("移動先パス", "Destination path") : L("名前", "Name")}
          value={name} onChangeText={setName} editable={!busy && !blocked} autoCapitalize="none" autoCorrect={false} style={inputStyle} />
      </> : null}
      {busy ? <ActivityIndicator color={colors.fg.secondary} /> : null}
      {error ? <Text accessibilityRole="alert" style={{ color: colors.status.danger }}>{error}</Text> : null}
      {blocked && original ? <>
        {button(L("下書きをコピー", "Copy draft"), () => void Clipboard.setStringAsync(draft))}
        {button(L("ホストの内容を確認", "Check host text"), readHostText)}
      </> : null}
      {latest ? <>
        <Text style={{ color: colors.fg.secondary }}>{latest.text === draft
          ? L("ホストの内容は下書きと一致しています。", "The host text matches your draft.")
          : L("ホストの現在の内容", "Current host text")}</Text>
        {latest.text !== draft ? <Text selectable style={{ color: colors.fg.primary, fontFamily: MONO_FONT_FAMILY }}>{latest.text}</Text> : null}
      </> : null}
    </BottomSheetModal>
  );
}

const styles = StyleSheet.create({
  button: { paddingHorizontal: 14, justifyContent: "center", minHeight: 44 },
  input: { borderWidth: StyleSheet.hairlineWidth, padding: 12, minHeight: 44, fontSize: 15 },
  editor: { minHeight: 220, fontFamily: MONO_FONT_FAMILY, textAlignVertical: "top" },
});
