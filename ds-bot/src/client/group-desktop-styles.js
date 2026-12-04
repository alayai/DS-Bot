export const GROUP_DESKTOP_CSS = `
.bt-group-resources,.bt-group-card,.bt-group-session,.bt-group-editor{display:flex;flex-direction:column;gap:12px;min-width:0}
.bt-group-resources p,.bt-group-resources h3,.bt-group-monitor h3{margin:0}
.bt-group-header{display:flex;align-items:center;justify-content:space-between;gap:10px}
.bt-group-header h3,.bt-group-title strong{font-size:15px;line-height:20px;font-weight:600}
.bt-group-title{flex:1;min-width:0;overflow-wrap:anywhere}
.bt-group-card,.bt-group-editor{padding:12px;border:1px solid var(--bt-line);border-radius:12px;background:var(--bt-card);overflow-wrap:anywhere}
.bt-group-icon{display:grid;place-items:center;flex:none;width:36px;height:36px;border-radius:10px;background:var(--bt-hover);color:var(--bt-ink-2)}
.bt-group-icon svg{width:18px;height:18px}
.bt-group-phase{display:inline-flex;align-items:center;gap:6px;border-radius:999px;padding:3px 8px;background:var(--bt-hover);color:var(--bt-ink-2);font-size:12px}
.bt-group-phase::before{content:'';width:6px;height:6px;flex:none;border-radius:50%;corner-shape:round;background:currentColor}
.bt-group-phase[data-ready]::before{background:var(--bt-green)}
.bt-group-card>.bt-computer-row{border-top:1px solid var(--bt-line);padding-top:10px;gap:6px}
.bt-group-card>.bt-computer-row>button:first-child,.bt-group-monitor>.bt-computer-row>button:first-child{background:var(--bt-accent-soft);color:var(--bt-accent)}
.bt-group-card>.bt-computer-row>button:last-child{margin-left:auto;color:var(--bt-danger)}
.bt-group-editor fieldset{display:grid;gap:8px;border:0;margin:0;padding:0;min-width:0}
.bt-group-editor label{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.bt-group-editor input:not([type=checkbox]),.bt-group-editor select{min-width:0;max-width:100%;padding:6px 8px;color:var(--bt-ink);background:var(--bt-main);border:1px solid var(--bt-line);border-radius:8px;font:inherit}
.bt-computer.bt-group-monitor{flex:none;overflow:visible;padding:0}
.bt-group-back{display:inline-flex;align-items:center;gap:4px;min-height:28px;border:0;background:none;color:var(--bt-ink-2);cursor:pointer;font:inherit}
.bt-group-back svg{width:16px;height:16px}
.bt-group-session{gap:8px}
.bt-group-session .bt-computer-screen{background:var(--bt-hover);width:100%;box-sizing:border-box}
.bt-group-files{padding:8px 0;border-top:1px solid var(--bt-line);overflow-wrap:anywhere}
.bt-group-files summary{cursor:pointer;font-weight:600;line-height:28px}
.bt-group-files input{max-width:100%}
.bt-group-monitor:fullscreen{box-sizing:border-box;padding:12px 20px;overflow:auto;background:var(--bt-main);color:var(--bt-ink);gap:8px}
.bt-group-monitor:fullscreen .bt-group-session{flex:1;min-height:min-content}
.bt-group-monitor:fullscreen .bt-computer-screen{flex:1;min-height:160px;aspect-ratio:auto}
@media(min-width:900px){
.bt-group-monitor:fullscreen{display:grid;grid-template-columns:auto minmax(0,1fr) auto;grid-template-rows:auto auto minmax(0,1fr);align-content:start}
.bt-group-monitor:fullscreen>.bt-group-header:first-child{grid-column:1/-1}
.bt-group-monitor:fullscreen>.bt-group-header:nth-child(2){grid-column:1;justify-content:start}
.bt-group-monitor:fullscreen>.bt-computer-row{grid-column:3;grid-row:2}
.bt-group-monitor:fullscreen>p[role=status]{grid-column:2;grid-row:2;align-self:center}
.bt-group-monitor:fullscreen>.bt-group-session{grid-column:1/-1;display:grid;grid-template-columns:auto auto minmax(180px,1fr) auto;grid-template-rows:minmax(160px,1fr) auto;min-height:0;align-items:center}
.bt-group-monitor:fullscreen .bt-computer-screen{grid-column:1/-1;align-self:stretch;height:100%}
.bt-group-monitor:fullscreen .bt-group-files{border:0;padding:0}
.bt-group-monitor:fullscreen .bt-group-files[open],.bt-group-monitor:fullscreen .bt-group-session>p{grid-column:1/-1}
.bt-group-monitor:fullscreen:has(>p[role=alert]){grid-template-rows:auto auto auto minmax(0,1fr)}
.bt-group-monitor:fullscreen>p[role=alert]{grid-column:1/-1}
}
.bt-panel-view:has(.bt-group-monitor)>.bt-drawer-id{display:none}
`
