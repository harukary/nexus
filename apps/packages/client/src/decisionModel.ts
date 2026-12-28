import type {DecisionModelSettings,DecisionPreset,DecisionProfile} from "./types";

export const DECISION_MODEL_PRESETS:ReadonlyArray<[DecisionPreset,string]>=[
  ["openrouter","OpenRouter"],["openai","OpenAI"],["gemini","Gemini"],["custom","Custom"]
];

export function decisionPresetLabel(preset:DecisionPreset):string{
  return DECISION_MODEL_PRESETS.find(([id])=>id===preset)?.[1]??preset;
}

export interface DecisionQuickOption {profile:DecisionProfile;model:string;active:boolean}

/** Every saved model of every connection, each one switchable in a single action. */
export function decisionQuickOptions(settings:DecisionModelSettings):DecisionQuickOption[]{
  return (settings.profiles??[]).flatMap(profile=>profile.savedModels.map(model=>
    ({profile,model,active:profile.id===settings.activeProfileId&&model===settings.model})));
}

const errors:Record<string,string>={
  profile_not_found:"This connection no longer exists. Reload and try again.",
  profile_limit_reached:"Delete a connection before adding another.",
  invalid_decision_model:"Check the model, base URL and API key format.",
  invalid_base_url:"Use an HTTPS base URL, or HTTP on loopback only.",
  base_url_required:"Enter a base URL for the custom preset.",
  model_required:"Enter a model before registering an API key.",
  api_key_required_for_endpoint_change:"Enter the API key again to change the endpoint.",
  secure_connection_required:"API key registration requires HTTPS or a loopback connection.",
  decision_model_not_configured:"Register an API key and model first.",
  config_unreadable:"The saved settings file on the Host cannot be read.",
  auth_failed:"The provider rejected the API key.",
  model_not_found:"The model or endpoint was not found (HTTP 404).",
  http_error:"The provider returned an error. Check the model and endpoint.",
  network_error:"Could not reach the provider.",
  timeout:"The provider did not answer in time.",
  invalid_response:"The model did not return the expected JSON."
};
export function decisionModelErrorLabel(code:string):string{
  return Object.hasOwn(errors,code)?errors[code]!:code;
}

export const DECISION_MODEL_AUTH_OFF_MESSAGE=
  "Turned off automatically: the provider rejected the API key. Automations run on mechanical checks only. Update the API key and save to turn it back on.";

export const DECISION_PROMPT_MAX_CHARS=4000;

export const DECISION_PROMPT_TEMPLATES:ReadonlyArray<{id:string;label:string;prompt:string}>=[
  {id:"support",label:"Support / CS",prompt:
    "Trigger when a customer is waiting for a reply or action: a new question, complaint, bug report, refund or cancellation request, or a follow-up on an open ticket. Do not trigger for automatic replies, spam, newsletters, or tickets that were only closed or relabeled."},
  {id:"incidents",label:"Errors / Incidents",prompt:
    "Trigger when there is a new kind of error, a failure that affects users, or a clear increase in error rate or severity. Do not trigger for known errors that continue at the same level, retries that succeeded, or changes only in timestamps and counts within normal variation."},
  {id:"issues",label:"Issues / PRs",prompt:
    "Trigger when an issue or pull request is opened or reopened, a review is requested, a check starts failing, or a person asks a question. Do not trigger for bot comments, label or assignee changes, or items that were only closed or merged."},
  {id:"metrics",label:"Metrics / Spend",prompt:
    "Trigger when spend, usage or a key metric moves well outside its recent level, crosses a budget or limit, or drops to zero unexpectedly. Do not trigger for small day-to-day variation or ordinary cumulative growth."}
];

/** Fills an empty prompt, or adds the template below what the operator already wrote. */
export function insertDecisionTemplate(current:string,template:string):string{
  const existing=current.trim();
  if(!existing)return template;
  if(existing.includes(template))return current;
  const next=existing+"\n\n"+template;
  return next.length>DECISION_PROMPT_MAX_CHARS?current:next;
}
