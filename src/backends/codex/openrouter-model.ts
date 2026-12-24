export const OPENROUTER_PROVIDER_ID = "openrouter";
export const OPENROUTER_API_KEY_ENV = "OPENROUTER_API_KEY";

export const OPENROUTER_MODELS = [
  { model: "deepseek/deepseek-v4-flash", displayName: "DeepSeek V4 Flash 0423" },
  { model: "deepseek/deepseek-v4-flash-0731", displayName: "DeepSeek V4 Flash 0731" },
  { model: "deepseek/deepseek-v4.1-flash", displayName: "DeepSeek V4.1 Flash" },
  { model: "qwen/qwen3.7-flash", displayName: "Qwen3.7 Flash" },
  { model: "qwen/qwen3.8-flash", displayName: "Qwen3.8 Flash" }
] as const;

const openRouterModelIds = new Set<string>(OPENROUTER_MODELS.map(({ model }) => model));

export function isOpenRouterModel(model: string | null | undefined): boolean {
  return model !== null && model !== undefined && openRouterModelIds.has(model);
}

export function openRouterCodexConfig(): Record<string, unknown> {
  return {
    model_providers: {
      [OPENROUTER_PROVIDER_ID]: {
        name: "OpenRouter",
        base_url: "https://openrouter.ai/api/v1",
        env_key: OPENROUTER_API_KEY_ENV,
        wire_api: "responses"
      }
    }
  };
}
