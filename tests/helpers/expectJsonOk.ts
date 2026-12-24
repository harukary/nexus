import { expect } from "vitest";

export function expectJsonOk<T>(response: { statusCode: number; json(): T }): T {
  expect(response.statusCode).toBe(200);
  return response.json();
}
