import type { ColorTokens, ResolvedColorScheme, ThemePresetId } from "./tokens";

type PresetPaletteSlice = Pick<ColorTokens, "bg" | "fg" | "border" | "accent" | "code">;

export const TRUE_BLACK_OVERRIDES = {
  bg: {
    chrome: "#09090B",
    canvas: "#000000",
    subtle: "#121316",
    raised: "#181A1E",
    pressed: "#22252B"
  },
  code: {
    bg: "#0B0C0E",
    gutterBg: "#060708"
  }
} as const;

export const SHARED_STATUS_TOKENS: Record<ResolvedColorScheme, ColorTokens["status"]> = {
  light: {
    running: "#1D4ED8",
    runningBg: "#EFF6FF",
    attention: "#9A5B00",
    attentionBg: "#FEF7E6",
    danger: "#B42318",
    dangerBg: "#FEF2F2",
    success: "#166534",
    successBg: "#ECFDF3",
    neutral: "#4B5563",
    neutralBg: "#F3F4F6"
  },
  dark: {
    running: "#60A5FA",
    runningBg: "#142238",
    attention: "#FBBF24",
    attentionBg: "#2A200D",
    danger: "#F87171",
    dangerBg: "#2C1417",
    success: "#4ADE80",
    successBg: "#10281B",
    neutral: "#A1A1AA",
    neutralBg: "#1F2024"
  }
};

export const SHARED_DIFF_TOKENS: Record<ResolvedColorScheme, ColorTokens["diff"]> = {
  light: {
    addBg: "#E7F6EC",
    addText: "#115E32",
    addGutter: "#D1F0DC",
    delBg: "#FDECEC",
    delText: "#991B1B",
    delGutter: "#FAD4D4",
    hunkBg: "#EEF2F7",
    hunkText: "#334155"
  },
  dark: {
    addBg: "#11291D",
    addText: "#86EFAC",
    addGutter: "#163826",
    delBg: "#2E1519",
    delText: "#FCA5A5",
    delGutter: "#3F1B21",
    hunkBg: "#1A2230",
    hunkText: "#93C5FD"
  }
};

const LIGHT_SCRIM = "rgba(17, 19, 21, 0.44)";
const DARK_SCRIM = "rgba(0, 0, 0, 0.68)";

export type PresetRegistry = Record<ThemePresetId, Record<ResolvedColorScheme, PresetPaletteSlice>>;

export const PRESET_REGISTRY: PresetRegistry = {
  mono: {
    light: {
      bg: {
        chrome: "#EEF0F2",
        canvas: "#FFFFFF",
        subtle: "#F4F5F7",
        raised: "#FFFFFF",
        pressed: "#E6E8EC",
        scrim: LIGHT_SCRIM
      },
      fg: {
        primary: "#111315",
        secondary: "#4F565E",
        muted: "#656D76",
        onAccent: "#FFFFFF"
      },
      border: {
        subtle: "#E6E8EC",
        default: "#D0D5DC",
        strong: "#656D76"
      },
      accent: {
        solid: "#181A1D",
        text: "#181A1D",
        soft: "#E7E9ED",
        border: "#AEB5BE"
      },
      code: {
        bg: "#F6F7F9",
        inlineBg: "#ECEEF1",
        gutterBg: "#F0F2F5",
        lineNumber: "#656D76",
        selectionBg: "rgba(24,26,29,0.10)"
      }
    },
    dark: {
      bg: {
        chrome: "#0D0E10",
        canvas: "#141518",
        subtle: "#1B1D21",
        raised: "#202227",
        pressed: "#282B31",
        scrim: DARK_SCRIM
      },
      fg: {
        primary: "#F3F4F6",
        secondary: "#A6ADB8",
        muted: "#8B93A0",
        onAccent: "#111315"
      },
      border: {
        subtle: "#23262C",
        default: "#31353E",
        strong: "#7D8590"
      },
      accent: {
        solid: "#EAECEF",
        text: "#E5E7EB",
        soft: "#25282E",
        border: "#4E5460"
      },
      code: {
        bg: "#181A1E",
        inlineBg: "#23262C",
        gutterBg: "#14161A",
        lineNumber: "#8B93A0",
        selectionBg: "rgba(234,236,239,0.16)"
      }
    }
  },
  forest: {
    light: {
      bg: {
        chrome: "#E6ECE9",
        canvas: "#F8FAF9",
        subtle: "#EDF2EF",
        raised: "#FFFFFF",
        pressed: "#DFE7E3",
        scrim: LIGHT_SCRIM
      },
      fg: {
        primary: "#121B17",
        secondary: "#485850",
        muted: "#586860",
        onAccent: "#FFFFFF"
      },
      border: {
        subtle: "#DFE6E2",
        default: "#C5D2CC",
        strong: "#5B6E65"
      },
      accent: {
        solid: "#1A614F",
        text: "#155948",
        soft: "#D8EAE3",
        border: "#86B5A4"
      },
      code: {
        bg: "#EFF4F1",
        inlineBg: "#E4ECE8",
        gutterBg: "#E9F0EC",
        lineNumber: "#586860",
        selectionBg: "rgba(26,97,79,0.14)"
      }
    },
    dark: {
      bg: {
        chrome: "#0C1210",
        canvas: "#121A17",
        subtle: "#18231F",
        raised: "#1E2B26",
        pressed: "#263630",
        scrim: DARK_SCRIM
      },
      fg: {
        primary: "#EDF4F0",
        secondary: "#9FB2A9",
        muted: "#859A90",
        onAccent: "#081C16"
      },
      border: {
        subtle: "#202E29",
        default: "#2E4039",
        strong: "#6F8A7E"
      },
      accent: {
        solid: "#52B797",
        text: "#6BD1B0",
        soft: "#19332A",
        border: "#346A58"
      },
      code: {
        bg: "#16201C",
        inlineBg: "#202E28",
        gutterBg: "#121B17",
        lineNumber: "#859A90",
        selectionBg: "rgba(82,183,151,0.20)"
      }
    }
  },
  teal: {
    light: {
      bg: {
        chrome: "#E5ECEE",
        canvas: "#F8FAFA",
        subtle: "#ECF2F4",
        raised: "#FFFFFF",
        pressed: "#DCE6E9",
        scrim: LIGHT_SCRIM
      },
      fg: {
        primary: "#12181F",
        secondary: "#495866",
        muted: "#5D6C7A",
        onAccent: "#FFFFFF"
      },
      border: {
        subtle: "#DEE7EA",
        default: "#C3D2D8",
        strong: "#586D78"
      },
      accent: {
        solid: "#15616D",
        text: "#115661",
        soft: "#D7EAEF",
        border: "#7EB2BE"
      },
      code: {
        bg: "#EFF4F6",
        inlineBg: "#E3ECEF",
        gutterBg: "#E8F0F3",
        lineNumber: "#5D6C7A",
        selectionBg: "rgba(21,97,109,0.14)"
      }
    },
    dark: {
      bg: {
        chrome: "#0B1114",
        canvas: "#11191D",
        subtle: "#172228",
        raised: "#1D2B32",
        pressed: "#25363F",
        scrim: DARK_SCRIM
      },
      fg: {
        primary: "#EDF3F6",
        secondary: "#9EB1BC",
        muted: "#8398A4",
        onAccent: "#07191E"
      },
      border: {
        subtle: "#1F2E36",
        default: "#2D414C",
        strong: "#6D8998"
      },
      accent: {
        solid: "#4EB2C2",
        text: "#67C8D8",
        soft: "#163038",
        border: "#2F6673"
      },
      code: {
        bg: "#152026",
        inlineBg: "#1F2E36",
        gutterBg: "#111A1F",
        lineNumber: "#8398A4",
        selectionBg: "rgba(78,178,194,0.20)"
      }
    }
  },
  ocean: {
    light: {
      bg: {
        chrome: "#E7ECF2",
        canvas: "#F8FAFC",
        subtle: "#EDF1F6",
        raised: "#FFFFFF",
        pressed: "#DFE6EF",
        scrim: LIGHT_SCRIM
      },
      fg: {
        primary: "#111722",
        secondary: "#485569",
        muted: "#5D6B80",
        onAccent: "#FFFFFF"
      },
      border: {
        subtle: "#E0E6EE",
        default: "#C5D0DF",
        strong: "#5B6D86"
      },
      accent: {
        solid: "#1E4E8C",
        text: "#1A467F",
        soft: "#DBE6F5",
        border: "#8AAAD4"
      },
      code: {
        bg: "#EFF3F8",
        inlineBg: "#E4EAF3",
        gutterBg: "#E9EEF5",
        lineNumber: "#5D6B80",
        selectionBg: "rgba(30,78,140,0.14)"
      }
    },
    dark: {
      bg: {
        chrome: "#0B0F16",
        canvas: "#111722",
        subtle: "#17202E",
        raised: "#1E293B",
        pressed: "#263449",
        scrim: DARK_SCRIM
      },
      fg: {
        primary: "#EEF2F7",
        secondary: "#9FAEC4",
        muted: "#8596B0",
        onAccent: "#081426"
      },
      border: {
        subtle: "#1F2B3D",
        default: "#2E3F58",
        strong: "#7088AA"
      },
      accent: {
        solid: "#68A3F0",
        text: "#7EB4F8",
        soft: "#192C47",
        border: "#34598A"
      },
      code: {
        bg: "#151E2C",
        inlineBg: "#1F2C3F",
        gutterBg: "#111824",
        lineNumber: "#8596B0",
        selectionBg: "rgba(104,163,240,0.20)"
      }
    }
  },
  warm: {
    light: {
      bg: {
        chrome: "#EFEBE5",
        canvas: "#FAF8F5",
        subtle: "#F2EEE8",
        raised: "#FFFFFF",
        pressed: "#E6E0D8",
        scrim: LIGHT_SCRIM
      },
      fg: {
        primary: "#1C1814",
        secondary: "#595047",
        muted: "#6E645A",
        onAccent: "#FFFFFF"
      },
      border: {
        subtle: "#E7E1D9",
        default: "#D2C8BC",
        strong: "#6F6459"
      },
      accent: {
        solid: "#7A3E1D",
        text: "#713819",
        soft: "#F1E2D7",
        border: "#C99A7D"
      },
      code: {
        bg: "#F4F0EA",
        inlineBg: "#EAE3DA",
        gutterBg: "#EEE8DF",
        lineNumber: "#6E645A",
        selectionBg: "rgba(122,62,29,0.14)"
      }
    },
    dark: {
      bg: {
        chrome: "#100E0C",
        canvas: "#171411",
        subtle: "#201C18",
        raised: "#27221D",
        pressed: "#312B25",
        scrim: DARK_SCRIM
      },
      fg: {
        primary: "#F5F1EC",
        secondary: "#B3A89C",
        muted: "#998D80",
        onAccent: "#1E1109"
      },
      border: {
        subtle: "#2B2620",
        default: "#3D362E",
        strong: "#887C6F"
      },
      accent: {
        solid: "#DC8F5E",
        text: "#E8A276",
        soft: "#352216",
        border: "#6E462E"
      },
      code: {
        bg: "#1D1915",
        inlineBg: "#2A241E",
        gutterBg: "#171411",
        lineNumber: "#998D80",
        selectionBg: "rgba(220,143,94,0.20)"
      }
    }
  }
};
