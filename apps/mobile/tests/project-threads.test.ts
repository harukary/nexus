import { describe, expect, it } from "vitest";
import { mergeProjectThreads } from "../src/utils/projectThreads";

const row = (conversationId: string, day: number) => ({ conversationId, createdAt: `2026-01-0${day}` }) as never;
const stream = (hasNextPage: boolean, ...conversations: never[]) => ({ hasNextPage, pages: [{ conversations, nextCursor: null }] });
const ids = (rows: Array<{ conversationId: string }>) => rows.map(r => r.conversationId);

describe("mergeProjectThreads", () => {
  it("interleaves active and archived threads newest first", () => {
    expect(ids(mergeProjectThreads([
      stream(false, row("c", 4), row("a", 2)),
      stream(false, row("d", 3), row("b", 1))
    ]))).toEqual(["c", "d", "a", "b"]);
  });

  it("holds back rows beyond a partially loaded stream", () => {
    expect(ids(mergeProjectThreads([
      stream(false, row("late", 5), row("early", 1)),
      stream(true, row("y", 3), row("x", 2))
    ]))).toEqual(["late", "y", "x"]);
  });

  it("lists a thread once while it moves between streams", () => {
    expect(ids(mergeProjectThreads([stream(false, row("a", 1)), stream(false, row("a", 1))]))).toEqual(["a"]);
  });
});
