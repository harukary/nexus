import { LocalFileActions } from "./LocalFileActions";
import { FileExplorer } from "./FileExplorer";
import type { Ask } from "./lineSelection";
import type { HostStatus } from "../shared/bridge";
import type { FileTabScope } from "./workspaceLayout";

export function FileTab({ host, scope, path, request, ask, askTarget, closed }: {
  host: HostStatus; scope: FileTabScope; path: string; request?: { line: number; token: string }; ask?: Ask; askTarget?: string; closed: () => void;
}) {
  return <div className="file-tab">
    <fieldset className="stable-controls" disabled={host.state !== "connected"}>
      <FileExplorer host={host} scope={scope} ask={ask} tab={{ path, line: request?.line ?? 1, token: request?.token ?? "", closed, askTarget, actions: <LocalFileActions host={host} scope={scope} path={path} /> }} />
    </fieldset>
  </div>;
}
