import React from "react";
import { Stack } from "expo-router";
import { ProjectAddProvider } from "../../src/features/project-add/ProjectAddState";

export default function ProjectAddLayout() {
  return (
    <ProjectAddProvider>
      <Stack screenOptions={{ headerShown: false }} />
    </ProjectAddProvider>
  );
}
