import { Folder } from "lucide-react";
import type { ProjectSummary } from "@nexus/client/types";
import { isProjectIconPath } from "@nexus/client/projectIcon";
import type { HostStatus } from "../shared/bridge";
import { useWorkspaceImage } from "./useHostImage";

export function ProjectIcon({ host, project, size = 15 }: { host: HostStatus; project?: ProjectSummary; size?: number }) {
  const rootId = project?.roots.find(root => root.isPrimary)?.rootId;
  const path = isProjectIconPath(project?.iconPath) ? project!.iconPath : null;
  const image = useWorkspaceImage(host, path && rootId ? { kind: "project", projectId: project!.id, rootId } : null, path);
  return image.url ? <img className="project-icon" src={image.url} width={size} height={size} alt="" /> : <Folder size={size} />;
}
