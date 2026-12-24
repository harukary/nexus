import { afterEach, describe, expect, it, vi } from "vitest";

import { createCatalogModelResolver, inferProviderFromModel } from "../../src/backends/model-resolution.js";
import { createTestStore } from "../helpers/createTestStore.js";

describe("backend model resolution", () => {
  const stores: ReturnType<typeof createTestStore>[] = [];
  afterEach(() => {
    for (const store of stores.splice(0)) store.close();
  });
  const setup = (model: string) => {
    const store = createTestStore();
    store.updateSettings({ ...store.getSettings(), model });
    stores.push(store);
    return store;
  };

  it("keeps Codex config and model catalog priority in one backend-owned resolver", async () => {
    const store = setup("gpt-configured");
    const listModels = vi.fn(async () => ({
      data: [
        { id: "default", model: "gpt-default", displayName: "Default", description: "", isDefault: true, defaultReasoningEffort: "medium" },
        { id: "config", model: "gpt-configured", displayName: "Configured", description: "", isDefault: false }
      ],
      nextCursor: null
    }));
    const readConfig = vi.fn(async () => ({ config: { model: "gpt-configured", model_reasoning_effort: "high" } }));
    const resolve = createCatalogModelResolver({
      store,
      appServerClient: { listModels },
      codexControlClient: { readConfig } as never
    });

    await expect(resolve({ backend: "codex" })).resolves.toMatchObject({
      model: "gpt-configured",
      reasoningEffort: "high",
      modelSource: "codex_global_config",
      reasoningSource: "codex_global_config"
    });
    expect(listModels).toHaveBeenCalledWith({ backend: "codex", limit: 100 });
    expect(readConfig).toHaveBeenCalledOnce();
  });

  it("returns explicit Codex settings without querying an unavailable provider", async () => {
    const listModels = vi.fn(async () => { throw new Error("offline"); });
    const readConfig = vi.fn(async () => { throw new Error("offline"); });
    const resolve = createCatalogModelResolver({ store: setup(""), appServerClient: { listModels }, codexControlClient: { readConfig } });
    await expect(resolve({ backend: "codex", preferredModel: "gpt-custom", preferredReasoningEffort: "high" }))
      .resolves.toMatchObject({ model: "gpt-custom", reasoningEffort: "high", usedPreferredModel: true, usedPreferredReasoningEffort: true });
    expect(listModels).not.toHaveBeenCalled();
    expect(readConfig).not.toHaveBeenCalled();
  });

  it("uses the unique catalog default when Nexus has no override, even if native config has a different model",async()=>{
    const store=setup("");
    const listModels=vi.fn(async()=>({nextCursor:null,data:[
      {id:"native",model:"native-model",displayName:"Native",description:"",isDefault:false},
      {id:"current",model:"catalog-default",displayName:"Default",description:"",isDefault:true}
    ]}));
    const resolve=createCatalogModelResolver({store,appServerClient:{listModels},
      codexControlClient:{readConfig:async()=>({config:{model:"native-model"}})} as never});
    await expect(resolve({backend:"codex"})).resolves.toMatchObject({model:"catalog-default",modelSource:"backend_default"});
    await expect(resolve({backend:"codex",preferredModel:"retired-explicit"})).resolves.toMatchObject({model:"retired-explicit",usedPreferredModel:true,modelSource:"unknown"});
    store.updateSettings({...store.getSettings(),model:"native-model"});
    await expect(resolve({backend:"codex"})).resolves.toMatchObject({model:"native-model",modelSource:"codex_global_config"});
    store.updateSettings({...store.getSettings(),model:""});
    listModels.mockResolvedValueOnce({nextCursor:null,data:[]});
    await expect(resolve({backend:"codex"})).resolves.toMatchObject({model:null,modelSource:"unknown"});
    listModels.mockResolvedValueOnce({nextCursor:null,data:[
      {id:"one",model:"one",displayName:"One",description:"",isDefault:true},
      {id:"two",model:"two",displayName:"Two",description:"",isDefault:true}
    ]});
    await expect(resolve({backend:"codex"})).resolves.toMatchObject({model:null,modelSource:"unknown"});
    listModels.mockRejectedValueOnce(new Error("offline"));
    await expect(resolve({backend:"codex"})).resolves.toMatchObject({model:null,modelSource:"unknown"});
  });

  it("resolves a preferred model through the generic catalog path", async () => {
    const backend = "opencode";
    const store = setup("");
    const listModels = vi.fn(async () => ({
      data: [
        { id: "default", model: "provider/default", displayName: "Default", description: "", isDefault: true, defaultReasoningEffort: "medium" },
        { id: "preferred", model: "provider/preferred", displayName: "Preferred", description: "", isDefault: false, defaultReasoningEffort: "high" }
      ],
      nextCursor: null
    }));
    const readConfig = vi.fn();
    const resolve = createCatalogModelResolver({
      store,
      appServerClient: { listModels },
      codexControlClient: { readConfig } as never
    });

    await expect(resolve({ backend, preferredModel: "provider/preferred" })).resolves.toMatchObject({
      model: "provider/preferred",
      reasoningEffort: "high",
      usedPreferredModel: true,
      reasoningSource: "backend_default"
    });
    expect(listModels).toHaveBeenCalledWith({ backend, limit: 100 });
    expect(readConfig).not.toHaveBeenCalled();
    expect(inferProviderFromModel("provider/preferred")).toBe("provider");
  });
  it.each(["codex", "claude"] as const)("resolves an off-page %s model and its reasoning defaults", async (backend) => {
    const store = setup("");
    const firstPage = Array.from({ length: 100 }, (_, index) => ({
      id: `first-${index}`, model: `provider/model-${index}`, displayName: "Model", description: "", isDefault: index === 0,
      defaultReasoningEffort: "low"
    }));
    const listModels = vi.fn(async ({ cursor }: { cursor?: string }) => cursor
      ? { data: [{ id: "preferred", model: "provider/off-page", displayName: "Preferred", description: "", isDefault: false, defaultReasoningEffort: "high" }], nextCursor: null }
      : { data: firstPage, nextCursor: "page-2" });
    const resolve = createCatalogModelResolver({ store, appServerClient: { listModels },
      codexControlClient: { readConfig: async () => ({ config: {} }) } as never });
    await expect(resolve({ backend, preferredModel: "provider/off-page" })).resolves.toMatchObject({
      model: "provider/off-page", reasoningEffort: "high", usedPreferredModel: true
    });
    expect(listModels).toHaveBeenCalledTimes(2);
    expect(listModels).toHaveBeenLastCalledWith({ backend, limit: 100, cursor: "page-2" });
  });

});
