export type WorkspaceConnector = {
  service: "gmail" | "google-drive" | "google-calendar";
  state: "available" | "disabled" | "inaccessible" | "connected" | "sign_in" | "enabled" | "unknown";
  reason?: "catalog_timeout" | "catalog_request_failed" | "catalog_response_invalid" | "catalog_incomplete";
};

function identify(name: unknown): WorkspaceConnector["service"] | undefined {
  if (typeof name !== "string") return;
  switch (name.toLowerCase().trim().replace(/[-_ ]/g, "")) {
    case "gmail": return "gmail";
    case "googledrive": return "google-drive";
    case "googlecalendar": return "google-calendar";
  }
}

// Preserve separate observations. A display name is never an account identifier.
export function workspaceInventory(source: "codex" | "antigravity", entries: unknown[]): WorkspaceConnector[] {
  const result: WorkspaceConnector[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || !("name" in entry)) continue;
    const service = identify(entry.name);
    if (!service) continue;
    const enabled = source === "codex" ? ("isEnabled" in entry ? entry.isEnabled : undefined) :
      ("enabled" in entry ? entry.enabled : undefined);
    const access = "isAccessible" in entry ? entry.isAccessible : undefined;
    result.push({service, state: enabled === false ? "disabled"
      : enabled !== true ? "unknown" : source === "antigravity" ? "enabled"
      : access === true ? "available" : access === false ? "inaccessible" : "unknown"});
  }
  return result;
}

export function claudeInventory(lines: string[]): WorkspaceConnector[] {
  const result: WorkspaceConnector[] = [];
  for (const line of lines) {
    const match = /^\s*claude\.ai\s+([^:]+):(.*)$/i.exec(line);
    const service = identify(match?.[1]);
    if (!service) continue;
    const status = match![2]!;
    result.push({service, state: /needs authentication|not authenticated|auth required/i.test(status)
      ? "sign_in" : /[✓✔]\s*connected\s*$/i.test(status) ? "connected" : "unknown"});
  }
  return result;
}

export async function discoverWorkspaceApps(read:(cursor:string|null,timeout:number)=>Promise<unknown>) {
  const deadline=Date.now()+38000;
  const apps:WorkspaceConnector[]=[];
  const seen=new Set<string>();
  let cursor:string|null=null;
  let reason: NonNullable<WorkspaceConnector["reason"]> = "catalog_incomplete";
  for(let page=0;page<10;page++){
    const remaining=deadline-Date.now();
    if (remaining <= 0) {
      reason = "catalog_timeout";
      break;
    }
    let response: unknown;
    try {
      response = await read(cursor, remaining);
    } catch (error) {
      reason = error instanceof Error && /timed out|timeout/i.test(error.message)
        ? "catalog_timeout"
        : "catalog_request_failed";
      break;
    }
    if (!response || typeof response !== "object" || !("data" in response) || !Array.isArray(response.data)) {
      reason = "catalog_response_invalid";
      break;
    }
    apps.push(...workspaceInventory("codex",response.data));
    if(new Set(apps.map(app=>app.service)).size===3)return apps;
    if(!("nextCursor" in response)||response.nextCursor===null)return apps;
    if(typeof response.nextCursor!=="string"||!response.nextCursor||seen.has(response.nextCursor))break;
    cursor=response.nextCursor;
    seen.add(response.nextCursor);
  }
  // A truncated catalogue cannot establish absence.
  for(const service of ["gmail","google-drive","google-calendar"] as const){
    if(!apps.some(app=>app.service===service))apps.push({service,state:"unknown",reason});
  }
  return apps;
}
