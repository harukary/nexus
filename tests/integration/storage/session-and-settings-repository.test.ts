import { afterEach, describe, expect, it } from "vitest";

import { createTestStore } from "../../helpers/createTestStore.js";
import type { SqliteStore } from "../../../src/storage/sqlite.js";

describe("RuntimeSettingsRepository (via SqliteStore facade)", () => {
  const stores: SqliteStore[] = [];

  afterEach(() => {
    while (stores.length > 0) {
      stores.pop()?.close();
    }
  });

  function setup(): SqliteStore {
    const store = createTestStore();
    stores.push(store);
    return store;
  }

  it("getSettings returns the migrated default row with the expected shape", () => {
    const store = setup();
    const settings = store.getSettings();
    expect(settings).toMatchObject({
      model: expect.any(String),
      approvalPolicy: expect.stringMatching(/^(untrusted|on-failure|on-request|never)$/),
      webSearchMode: expect.stringMatching(/^(disabled|cached|live)$/),
      cwdPolicy: expect.stringMatching(/^(restricted|unrestricted)$/)
    });
  });

  it("updateSettings persists every field and the next getSettings call reads them back", () => {
    const store = setup();
    const updated = store.updateSettings({
      model: "openai-codex/gpt-5.1",
      approvalPolicy: "never",
      webSearchMode: "cached",
      cwdPolicy: "restricted"
    });
    expect(updated).toMatchObject({
      model: "openai-codex/gpt-5.1",
      approvalPolicy: "never",
      webSearchMode: "cached",
      cwdPolicy: "restricted"
    });
    expect(store.getSettings()).toMatchObject({
      model: "openai-codex/gpt-5.1",
      webSearchMode: "cached"
    });
  });
});
