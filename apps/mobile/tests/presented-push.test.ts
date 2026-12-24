import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parsePresentedPush } from "@nexus/client/cloudNotifications";

const account = "acc_1:a.b-c";
const request = (identifier: string, data: unknown = {}) => ({ identifier, content: { data } });
const foreign = (tag: string) =>
  "expo-notifications://foreign_notifications?tag=" + encodeURIComponent(tag) + "&id=0";

describe("parsePresentedPush", () => {
  it("identifies an FCM-drawn notification by its tag", () => {
    // Android fills data with notification extras, never with the push data.
    const extras = { "android.title": "Turn completed" };
    expect(parsePresentedPush(request(foreign("nexus.notification:42:" + account), extras), account)).toBe(42);
  });

  it("still identifies app-presented notifications and iOS by data", () => {
    const data = { kind: "nexus.notification", notificationId: 7, accountId: account };
    expect(parsePresentedPush(request("0:1234%abc", data), account)).toBe(7);
  });

  it.each([
    foreign("FCM-Notification:123456"),
    foreign("nexus.notification:42:other"),
    foreign("nexus.notification:0:" + account),
    foreign("nexus.notification:9007199254740993:" + account),
    "expo-notifications://foreign_notifications?id=0",
    "expo-notifications://foreign_notifications?tag=%E0%A4%A&id=0",
    "nexus.notification:42:" + account
  ])("leaves %s alone", identifier => {
    expect(parsePresentedPush(request(identifier), account)).toBeNull();
  });

  // The identifier format is internal to expo-notifications; fail on upgrade if it moves.
  it("matches the identifier built by the installed expo-notifications", () => {
    const root = path.dirname(createRequire(import.meta.url).resolve("expo-notifications/package.json"));
    const source = readFileSync(path.join(root,
      "android/src/main/java/expo/modules/notifications/service/delegates/ExpoPresentationDelegate.kt"), "utf8");
    expect(source).toContain('INTERNAL_IDENTIFIER_SCHEME = "expo-notifications"');
    expect(source).toContain('INTERNAL_IDENTIFIER_AUTHORITY = "foreign_notifications"');
    expect(source).toContain('INTERNAL_IDENTIFIER_TAG_KEY = "tag"');
  });
});
