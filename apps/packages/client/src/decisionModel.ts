import type {DecisionPreset} from "./types";

export const DECISION_MODEL_PRESETS:ReadonlyArray<[DecisionPreset,string]>=[
  ["openrouter","OpenRouter"],["openai","OpenAI"],["gemini","Gemini"],["custom","Custom"]
];

const errors:Record<string,string>={
  invalid_decision_model:"Check the model, base URL and API key format.",
  invalid_base_url:"Use an HTTPS base URL, or HTTP on loopback only.",
  base_url_required:"Enter a base URL for the custom preset.",
  model_required:"Enter a model before registering an API key.",
  api_key_required_for_endpoint_change:"Enter the API key again to change the endpoint.",
  secure_connection_required:"API key registration requires HTTPS or a loopback connection.",
  decision_model_not_configured:"Register an API key and model first.",
  config_unreadable:"The saved settings file on the Host cannot be read.",
  auth_failed:"The provider rejected the API key.",
  http_error:"The provider returned an error. Check the model and endpoint.",
  network_error:"Could not reach the provider.",
  timeout:"The provider did not answer in time.",
  invalid_response:"The model did not return the expected JSON."
};
export function decisionModelErrorLabel(code:string):string{
  return Object.hasOwn(errors,code)?errors[code]!:code;
}
