import fs from "node:fs";
import path from "node:path";

import {
  CLIENT_MANIFEST_FILENAME,
  CLIENT_PROMPTS_MANIFEST_FILENAME,
  SOURCE_STATE_FILENAME,
  resolveNexusContextHome,
  resolveOptionalPath,
} from "./shared-context-policy.js";
import { prepareContextComposition, resolveUserContextRoot } from "./context-composer.js";
import { buildContextOriginManifest, writeContextOriginManifest } from "./context-origin-manifest.js";
import { assertCommonContextGitClean } from "./common-context-git.js";
import { loadNexusConfig } from "../config/product-config.js";
import { syncAntigravityContext, type AntigravityContextResult } from "./antigravity-context.js";
import { syncNativeMcp } from "./shared-mcp.js";
import { assertGeneratedFile, copyFileIfChanged, ensureDir, inspectSyncTree, syncTree, writeGeneratedFile, writeLineManifest } from "./sync-tree.js";

export { resolveNexusContextHome } from "./shared-context-policy.js";

export type SharedContextSyncResult = {
  runtimeRoot: string;
  commonSourceRoot: string;
  userSourceRoot: string;
  composition: {
    commonSkills: number;
    userSkills: number;
    commonPromptsFiles: number;
    userPromptsFiles: number;
    disabledSkills: string[];
  };
  removedLegacySurfaces: string[];
  originManifest: {
    commonSkills: number;
    privateUserSkills: number;
    commonPrompts: number;
    privateUserPrompts: number;
  };
  codex: {
    agentsUpdated: boolean;
    skillsFilesSynced: number;
    skillsFilesDeleted: number;
  };
  opencode: {
    agentsUpdated: boolean;
    skillsFilesSynced: number;
    skillsFilesDeleted: number;
  };
  claude: {
    claudeMdUpdated: boolean;
    skillsFilesSynced: number;
    skillsFilesDeleted: number;
  };
  antigravity?: AntigravityContextResult;
  mcp: ReturnType<typeof syncNativeMcp>;
};

const OPENCODE_CONFIG_CANDIDATE_FILENAMES = ["opencode.jsonc", "opencode.json"] as const;
const LEGACY_INTERMEDIATE_NAMES = ["AGENTS.md", "skills", "prompts"] as const;

type ClientSyncResult = Pick<SharedContextSyncResult, "codex" | "opencode" | "claude">;

export class SharedContextSync {
  readonly commonSourceRoot: string;
  readonly userSourceRoot: string;
  readonly runtimeRoot: string;
  readonly sourceStatePath: string;
  readonly codexRoot: string;
  readonly codexAgentsPath: string;
  readonly codexSkillsDir: string;
  readonly codexPromptsDir: string;
  readonly opencodeRoot: string;
  readonly opencodeAgentsPath: string;
  readonly opencodeSkillsDir: string;
  readonly claudeRoot: string;
  readonly claudeMdPath: string;
  readonly claudeSkillsDir: string;
  readonly sourceOpencodeConfigDir: string;
  readonly configRoot: string;
  private readonly enforceCleanCommon: boolean;
  private readonly antigravityHome: string | undefined;

  constructor(input: {
    commonContextRoot: string;
    nexusContextHome?: string;
    codexHome: string;
    opencodeConfigHome?: string;
    claudeHome?: string;
    antigravityHome?: string;
    configHome?: string;
    enforceCleanCommon?: boolean;
  }) {
    this.commonSourceRoot = path.resolve(input.commonContextRoot);
    this.enforceCleanCommon = input.enforceCleanCommon === true;
    this.antigravityHome = input.antigravityHome;
    this.runtimeRoot = resolveNexusContextHome(input.nexusContextHome);
    this.configRoot = path.resolve(input.configHome ?? input.nexusContextHome ?? this.runtimeRoot);
    this.userSourceRoot = resolveUserContextRoot(this.runtimeRoot);
    this.sourceStatePath = path.join(this.runtimeRoot, SOURCE_STATE_FILENAME);
    this.codexRoot = path.resolve(input.codexHome);
    this.codexAgentsPath = path.join(this.codexRoot, "AGENTS.md");
    this.codexSkillsDir = path.join(this.codexRoot, "skills");
    this.codexPromptsDir = path.join(this.codexRoot, "prompts");
    this.sourceOpencodeConfigDir = path.join(this.runtimeRoot, ".config", "opencode");
    this.opencodeRoot = resolveOptionalPath(
      input.opencodeConfigHome,
      path.join(this.runtimeRoot, ".config", "opencode"),
    );
    this.opencodeAgentsPath = path.join(this.opencodeRoot, "AGENTS.md");
    this.opencodeSkillsDir = path.join(this.opencodeRoot, "skills");
    this.claudeRoot = resolveOptionalPath(input.claudeHome, path.join(this.runtimeRoot, ".claude"));
    this.claudeMdPath = path.join(this.claudeRoot, "CLAUDE.md");
    this.claudeSkillsDir = path.join(this.claudeRoot, "skills");
  }

  sync(): SharedContextSyncResult {
    if (this.enforceCleanCommon) {
      assertCommonContextGitClean(this.commonSourceRoot);
    }
    const loadedConfig = loadNexusConfig({ nexusHome: this.configRoot });
    const prepared = prepareContextComposition({
      commonRoot: this.commonSourceRoot,
      nexusContextHome: this.runtimeRoot,
      codexHome: this.codexRoot,
      config: loadedConfig.config,
    });
    try {
      const clientInput = {
        agentsPath: prepared.agentsPath,
        codexSkillsDir: prepared.skillsFor("codex"),
        opencodeSkillsDir: prepared.skillsFor("opencode"),
        claudeSkillsDir: prepared.skillsFor("claude"),
        promptsDir: prepared.promptsDir,
      };
      const antigravity = this.antigravityHome ? syncAntigravityContext({
        home: this.antigravityHome, userRoot: this.userSourceRoot, skillsDir: prepared.skillsFor("antigravity"),
        agentsPath: prepared.agentsPath, promptsDir: prepared.promptsDir,
        config: loadedConfig.config,nexusHome:this.configRoot,
      }) : undefined;
      const clients = this.syncEffectiveToClients(clientInput);
      const mcp = syncNativeMcp(this.userSourceRoot, {
        codex: this.codexRoot, claude: this.claudeRoot, opencode: this.opencodeRoot,
      },this.configRoot);
      const originManifest = buildContextOriginManifest({
        commonRoot: this.commonSourceRoot,
        userRoot: this.userSourceRoot,
        config: loadedConfig.config,
      });
      for (const backendRoot of [this.codexRoot, this.opencodeRoot, this.claudeRoot]) {
        writeContextOriginManifest(backendRoot, originManifest);
      }
      const removedLegacySurfaces = this.removeMigratedLegacyIntermediateSurfaces();
      writeLineManifest(this.sourceStatePath, ["initialized", "composed", "direct_backend_publish"]);
      return {
        runtimeRoot: this.runtimeRoot,
        commonSourceRoot: this.commonSourceRoot,
        userSourceRoot: this.userSourceRoot,
        composition: {
          commonSkills: prepared.result.commonSkills,
          userSkills: prepared.result.userSkills,
          commonPromptsFiles: prepared.result.commonPromptsFiles,
          userPromptsFiles: prepared.result.userPromptsFiles,
          disabledSkills: prepared.result.disabledSkills,
        },
        removedLegacySurfaces,
        originManifest: {
          commonSkills: Object.values(originManifest.skills).filter((origin) => origin === "common").length,
          privateUserSkills: Object.values(originManifest.skills).filter((origin) => origin === "private_user").length,
          commonPrompts: Object.values(originManifest.prompts).filter((origin) => origin === "common").length,
          privateUserPrompts: Object.values(originManifest.prompts).filter((origin) => origin === "private_user").length,
        },
        ...clients,
        mcp,
        ...(antigravity ? { antigravity } : {}),
      };
    } finally {
      prepared.finalize();
    }
  }

  private syncEffectiveToClients(input: {
    agentsPath: string;
    codexSkillsDir: string;
    opencodeSkillsDir: string;
    claudeSkillsDir: string;
    promptsDir: string;
  }): ClientSyncResult {
    ensureDir(this.codexRoot);
    ensureDir(this.opencodeRoot);
    ensureDir(this.claudeRoot);
    const agents = fs.readFileSync(input.agentsPath, "utf8");
    const codexSkillsTree = {
      sourceDir: input.codexSkillsDir, targetDir: this.codexSkillsDir,
      manifestPath: path.join(this.codexRoot, CLIENT_MANIFEST_FILENAME), excludeTopLevelDotSystem: true,
    };
    const codexPromptsTree = {
      sourceDir: input.promptsDir, targetDir: this.codexPromptsDir,
      manifestPath: path.join(this.codexRoot, CLIENT_PROMPTS_MANIFEST_FILENAME),
    };
    const opencodeSkillsTree = {
      sourceDir: input.opencodeSkillsDir, targetDir: this.opencodeSkillsDir,
      manifestPath: path.join(this.opencodeRoot, CLIENT_MANIFEST_FILENAME), excludeTopLevelDotSystem: true,
    };
    const claudeSkillsTree = {
      sourceDir: input.claudeSkillsDir, targetDir: this.claudeSkillsDir,
      manifestPath: path.join(this.claudeRoot, CLIENT_MANIFEST_FILENAME), excludeTopLevelDotSystem: true,
    };
    const opencodeConfigs = OPENCODE_CONFIG_CANDIDATE_FILENAMES.flatMap(fileName => {
      const source = path.join(this.sourceOpencodeConfigDir, fileName);
      const target = path.join(this.opencodeRoot, fileName);
      return fs.existsSync(source) && path.resolve(source) !== path.resolve(target) ? [{ source, target }] : [];
    });

    for (const tree of [codexSkillsTree, codexPromptsTree, opencodeSkillsTree, claudeSkillsTree]) inspectSyncTree(tree);
    assertGeneratedFile(this.codexRoot, this.codexAgentsPath);
    assertGeneratedFile(this.opencodeRoot, this.opencodeAgentsPath);
    assertGeneratedFile(this.claudeRoot, this.claudeMdPath);
    for (const { target } of opencodeConfigs) assertGeneratedFile(this.opencodeRoot, target);

    const codexAgentsUpdated = writeGeneratedFile(this.codexAgentsPath, agents);
    const opencodeAgentsUpdated = writeGeneratedFile(this.opencodeAgentsPath, agents);
    const claudeMdUpdated = writeGeneratedFile(this.claudeMdPath, agents);
    const codexSkills = syncTree(codexSkillsTree);
    syncTree(codexPromptsTree);
    const opencodeSkills = syncTree(opencodeSkillsTree);
    const claudeSkills = syncTree(claudeSkillsTree);
    for (const { source, target } of opencodeConfigs) copyFileIfChanged(source, target);

    return {
      codex: {
        agentsUpdated: codexAgentsUpdated,
        skillsFilesSynced: codexSkills.synced,
        skillsFilesDeleted: codexSkills.deleted,
      },
      opencode: {
        agentsUpdated: opencodeAgentsUpdated,
        skillsFilesSynced: opencodeSkills.synced,
        skillsFilesDeleted: opencodeSkills.deleted,
      },
      claude: {
        claudeMdUpdated,
        skillsFilesSynced: claudeSkills.synced,
        skillsFilesDeleted: claudeSkills.deleted,
      },
    };
  }

  private removeMigratedLegacyIntermediateSurfaces(): string[] {
    const migrationMarker = path.join(this.userSourceRoot, ".context-layout-v1");
    if (!fs.existsSync(migrationMarker)) {
      return [];
    }
    const removed: string[] = [];
    for (const name of LEGACY_INTERMEDIATE_NAMES) {
      const targetPath = path.join(this.runtimeRoot, name);
      if (!fs.existsSync(targetPath) && !fs.lstatSync(targetPath, { throwIfNoEntry: false })) {
        continue;
      }
      fs.rmSync(targetPath, { recursive: true, force: true });
      removed.push(targetPath);
    }
    return removed;
  }
}
