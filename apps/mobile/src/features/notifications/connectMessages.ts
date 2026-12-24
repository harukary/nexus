import {CloudNotificationsError} from "@nexus/client/cloudNotifications";

export function messageFor(e:unknown,L:(ja:string,en:string)=>string){
  if(e instanceof CloudNotificationsError){
    if(e.code==="sign_in_cancelled")return "";
    if(e.code==="invalid_credentials")return L("メールアドレスまたはパスワードが違います。","Incorrect email or password.");
    if(e.code==="email_in_use")return L("このメールアドレスは登録済みです。ログインするか、パスワードを再設定してください。","This email is already registered. Sign in or reset your password.");
    if(e.code==="weak_password")return L("パスワードは8文字以上にしてください。","Use a password of at least 8 characters.");
    if(e.code==="invalid_email")return L("メールアドレスとパスワードを確認してください。","Check your email address and password.");
    if(e.code==="email_unverified")return L("まだ確認できていません。メール内のリンクを開いてください。","Not verified yet. Open the link in the email.");
    if(e.code==="provider_conflict")return L("このログイン方法は別のアカウントに登録されています。元のアカウントでログインしてください。","This sign-in method belongs to another account. Sign in with the original method.");
    if(e.code==="deletion_pending")return L("削除処理が完了していません。再度本人確認して削除するか、サポートにお問い合わせください。","Deletion is not confirmed. Reauthenticate and retry deletion, or contact support.");
    if(e.status===429)return L("上限に達しました。時間をおいて再試行してください。","Limit reached. Try again later.");
    if(e.code==="region_unavailable")return L("この地域ではNexus Connectを提供していません。","Nexus Connect is not available in your region.");
    if(e.code==="account_disabled")return L("このクラウドアカウントは利用できません。","This cloud account is unavailable.");
    if(e.code==="reauthentication_required"||e.code==="apple_reauthentication_required")return L("本人確認が必要です。もう一度ログインしてください。","Verify your identity again.");
  }
  return L("操作を確認できませんでした。接続を確認して再試行してください。","Could not confirm the operation. Check your connection and try again.");
}
