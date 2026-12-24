import { useI18n } from "../../i18n/I18nProvider";
import { NexusApiError } from "@nexus/client/client";

const messages = {
  add: ["プロジェクトを追加", "Add project"],
  environment: ["実行環境", "Environment"],
  new: ["新規プロジェクト", "New project"],
  local: ["ホスト上のフォルダ", "Local folder"],
  git: ["Git URL", "Git URL"],
  github: ["GitHub リポジトリ", "GitHub repository"],
  path: ["フォルダのパス", "Folder path"],
  folder: ["フォルダ", "Folder"],
  parent: ["作成先の親フォルダ", "Destination parent"],
  chooseFolder: ["フォルダを選ぶ", "Choose a folder"],
  selectFolder: ["このフォルダを選択", "Select folder"],
  parentFolder: ["親フォルダへ", "Parent folder"],
  otherFolder: ["フォルダを変更", "Change folder"],
  folderName: ["フォルダ名", "Folder name"],
  displayName: ["表示名（任意）", "Display name (optional)"],
  lookup: ["リポジトリを照会", "Look up repository"],
  create: ["プロジェクトを作成", "Create project"],
  clone: ["クローンして追加", "Clone project"],
  destination: ["作成先", "Destination"],
  openRegistered: ["登録済みプロジェクトを開く", "Open registered project"],
  registered: ["登録済み", "Registered"],
  olderServer: ["フォルダ参照・作成にはホストの Nexus を更新してください。", "Update Nexus on this host to browse or create folders."],
  noRoots: ["利用できるプロジェクトルートがありません。", "No project roots are available."],
  offline: ["ホストに接続できません。", "Host is unreachable."],
  loading: ["読み込み中", "Loading"],
  noFolders: ["該当するフォルダはありません。", "No matching folders."],
  loadMore: ["さらに表示", "Load more"],
  back: ["戻る", "Back"],
  retry: ["再試行", "Retry"],
  editDestination: ["作成先を指定し直す", "Choose a different destination"],
  resume: ["作成処理を確認", "View project creation"],
  preparing: ["作成先を準備しています", "Preparing destination"],
  initializing: ["Git リポジトリを初期化しています", "Initializing Git repository"],
  cloning: ["リポジトリをクローンしています", "Cloning repository"],
  registering: ["プロジェクトを登録しています", "Registering project"],
  public: ["公開", "Public"],
  private: ["非公開", "Private"],
  internal: ["組織内", "Internal"],
  pathInvalid: ["絶対パスか ~/ で始まるパスを入力してください。", "Enter an absolute path or one starting with ~/."],
  pathDenied: ["このパスは許可されていません。", "This path is outside the permitted folders or is protected."],
  pathMissing: ["フォルダが見つかりません。", "Folder unavailable or missing."],
  pathUnreadable: ["このフォルダを読み取れません。", "This folder could not be read."],
  destinationExists: ["この作成先は使用済みです。別の名前か親フォルダを選んでください。", "This destination is already in use. Choose another name or parent folder."],
  remoteInvalid: ["HTTPS または SSH の Git URL を入力してください。", "Enter an HTTPS or SSH Git URL."],
  remoteDenied: ["この Git 接続先は選択したホストで許可されていません。", "This Git remote is not permitted on the selected host."],
  githubInvalid: ["GitHub のリポジトリ URL または owner/repo を入力してください。", "Enter a GitHub repository URL or owner/repo."],
  repositoryUnavailable: ["リポジトリを確認できませんでした。URL とホストの接続を確認してください。", "Repository lookup failed. Check the URL and the host connection."],
  authRequired: ["リポジトリを確認できませんでした。ホスト側の認証とアクセス権を確認してください。", "Repository access failed. Check credentials and access on the host."],
  gitUnavailable: ["選択したホストで Git を利用できません。", "Git is unavailable on the selected host."],
  gitTimeout: ["Git の処理がタイムアウトしました。", "The Git operation timed out."],
  initFailed: ["Git リポジトリを初期化できませんでした。", "Could not initialize the Git repository."],
  cloneFailed: ["リポジトリをクローンできませんでした。", "Could not clone the repository."],
  registerFailed: ["プロジェクトを登録できませんでした。", "Could not register the project."],
  interrupted: ["作成処理が中断されました。作成先を確認してください。", "Creation was interrupted. Check the destination folder."],
  retained: ["作成先にファイルが残っています。", "Files remain in the destination folder."],
  receiptMissing: ["この作成処理の結果をホストで確認できません。作成先を確認してください。", "The host no longer has a result for this request. Check the destination folder."],
  invalidInput: ["パスとフォルダ名を確認してください。", "Check the path and folder name."],
  requestConflict: ["この作成依頼は別の内容で受付済みです。", "This request ID has already been used for a different project."],
  creationFailed: ["作成処理を完了できませんでした。", "Could not complete project creation."],
  saveFailed: ["端末に作成依頼を保存できませんでした。", "Could not save the creation request on this device."]
} as const;

type Label = keyof typeof messages;
const errors: Record<string, Label> = {
  project_path_not_absolute: "pathInvalid",
  project_path_not_allowed: "pathDenied",
  project_path_not_directory: "pathMissing",
  project_path_unreadable: "pathUnreadable",
  project_destination_exists: "destinationExists",
  project_path_in_use: "destinationExists",
  project_creation_in_progress: "destinationExists",
  project_remote_invalid: "remoteInvalid",
  project_remote_host_denied: "remoteDenied",
  project_github_repository_invalid: "githubInvalid",
  project_repository_unavailable: "repositoryUnavailable",
  project_repository_auth_required: "authRequired",
  project_git_unavailable: "gitUnavailable",
  project_git_timeout: "gitTimeout",
  project_init_failed: "initFailed",
  project_clone_failed: "cloneFailed",
  project_registration_failed: "registerFailed",
  project_creation_interrupted: "interrupted",
  project_request_conflict: "requestConflict",
  project_creation_not_found: "receiptMissing",
  validation_error: "invalidInput"
};

export function useProjectAddCopy() {
  const { locale } = useI18n();
  return (label: Label) => messages[label][locale === "ja" ? 0 : 1];
}

export function projectAddError(error: unknown): Label {
  if (typeof error === "string") return errors[error] ?? "creationFailed";
  if (error instanceof NexusApiError) {
    if (error.kind === "network" || error.kind === "tls" || error.kind === "uncertain") return "offline";
    if (error.code && errors[error.code]) return errors[error.code];
  }
  return "creationFailed";
}

export function isOldProjectServer(error: unknown) {
  return error instanceof NexusApiError && (error.statusCode === 404 || error.code === "device_scope_forbidden");
}
