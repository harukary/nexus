import { PRESETS, setAppearance, useAppearance, type Appearance } from "./appearance";

const PRESET_LABEL = { mono: "Mono", forest: "Forest", teal: "Teal", ocean: "Ocean", warm: "Warm" } as const;

export function AppearanceSettings() {
  const value = useAppearance();
  const size = (label: string, current: number, min: number, max: number, change: (n: number) => void) =>
    <label className="field">{label} · {current}px<input type="range" aria-label={label} min={min} max={max} value={current} onChange={e => change(Number(e.target.value))} /></label>;
  return <><div className="settings-card">
    <h2>Navigation</h2>
    <label className="ui-switch-row"><span>Show Pages tab<small>Pages also open from Project › Files and from links in threads.</small></span><input type="checkbox" className="ui-switch-input" checked={value.pagesTab} onChange={e => setAppearance({ pagesTab: e.target.checked })} /></label>
  </div><div className="settings-card">
    <h2>Reading</h2>
    <label className="field">Accent theme<select value={value.preset} onChange={e => setAppearance({ preset: e.target.value as Appearance["preset"] })}>{PRESETS.map(item => <option key={item} value={item}>{PRESET_LABEL[item]}</option>)}</select></label>
    <label className="ui-switch-row"><span>True Black in dark appearance</span><input type="checkbox" className="ui-switch-input" checked={value.trueBlack} onChange={e => setAppearance({ trueBlack: e.target.checked })} /></label>
    {size("Text size", value.baseFontSize, 11, 22, baseFontSize => setAppearance({ baseFontSize }))}
    <label className="ui-switch-row"><span>Automatic code size</span><input type="checkbox" className="ui-switch-input" checked={value.codeFontSize === null} onChange={e => setAppearance({ codeFontSize: e.target.checked ? null : 12 })} /></label>
    {value.codeFontSize !== null && size("Code size", value.codeFontSize, 8, 18, codeFontSize => setAppearance({ codeFontSize }))}
    <label className="ui-switch-row"><span>Wrap long lines in code</span><input type="checkbox" className="ui-switch-input" checked={value.codeWordBreak} onChange={e => setAppearance({ codeWordBreak: e.target.checked })} /></label>
    <label className="field">Tool activity<select value={value.toolCallDefault} onChange={e => setAppearance({ toolCallDefault: e.target.value as Appearance["toolCallDefault"] })}>
      <option value="summary">Open while running</option><option value="collapsed">Always collapsed</option><option value="expanded">Keep expanded</option></select></label>
  </div></>;
}
