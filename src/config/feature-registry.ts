export const FEATURE_IDS = [
  "cron",
  "heartbeat",
  "browser",
  "computer",
  "mobile",
  "notion",
  "revenueCat",
] as const;

export type FeatureId = (typeof FEATURE_IDS)[number];

export type FeatureDefinition = {
  id: FeatureId;
  defaultEnabled: boolean;
  restartRequired: boolean;
  skills: string[];
  dependencies: FeatureId[];
  description: string;
};

export const FEATURE_REGISTRY: Record<FeatureId, FeatureDefinition> = {
  cron: {
    id: "cron",
    defaultEnabled: true,
    restartRequired: false,
    skills: [],
    dependencies: [],
    description: "Automatic scheduled execution (saved definitions and explicit manual runs remain available)",
  },
  heartbeat: {
    id: "heartbeat",
    defaultEnabled: false,
    restartRequired: false,
    skills: [],
    dependencies: [],
    description: "Heartbeat automation",
  },
  browser: {
    id: "browser",
    defaultEnabled: true,
    restartRequired: false,
    skills: ["browser"],
    dependencies: [],
    description: "Managed browser automation",
  },
  computer: {
    id: "computer",
    defaultEnabled: true,
    restartRequired: false,
    skills: ["computer"],
    dependencies: [],
    description: "macOS desktop computer-use",
  },
  mobile: {
    id: "mobile",
    defaultEnabled: true,
    restartRequired: false,
    skills: ["mobile"],
    dependencies: [],
    description: "iOS Simulator and Android Emulator operations",
  },
  notion: {
    id: "notion",
    defaultEnabled: true,
    restartRequired: false,
    skills: [],
    dependencies: [],
    description: "Notion integration",
  },
  revenueCat: {
    id: "revenueCat",
    defaultEnabled: true,
    restartRequired: false,
    skills: [],
    dependencies: [],
    description: "RevenueCat integration",
  },
};

export function featureForSkill(skillName: string): FeatureDefinition | null {
  for (const definition of Object.values(FEATURE_REGISTRY)) {
    if (definition.skills.includes(skillName)) {
      return definition;
    }
  }
  return null;
}
