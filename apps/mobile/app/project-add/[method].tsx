import React from "react";
import { Redirect, useLocalSearchParams } from "expo-router";
import { ProjectAddMethodScreen } from "../../src/features/project-add/ProjectAddScreens";

export default function ProjectAddMethodRoute() {
  const { method } = useLocalSearchParams<{ method: string }>();
  if (method !== "new" && method !== "local" && method !== "git" && method !== "github") {
    return <Redirect href="/project-add" />;
  }
  return <ProjectAddMethodScreen method={method} />;
}
