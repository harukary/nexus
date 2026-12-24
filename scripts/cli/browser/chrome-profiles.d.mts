export class ProfileError extends Error {
  readonly code: string;
  constructor(code: string, message: string);
}
export const DEFAULT_PROFILE_ID: "nexus";
export function validateProfileId(id: unknown): string;
export function privateDir(dir:string,create?:boolean):boolean;
export function withLock<T>(file:string,action:()=>Promise<T>|T,options?:{wait?:boolean}):Promise<T>;
export function debuggingPort(generation: string): number;
export function verifyLoopbackListeners(raw: string, pid: number, port: number): boolean;
export type ProfileStatus = {
  id: string;
  status: "absent" | "stopped" | "starting" | "running" | "unreachable" | "error" | "removed";
  activeSessions: number;
  code?: string;
};
export type ProfileLease = { port: number; generation: string };
export class ChromeProfiles {
  constructor(nexusHome: string);
  status(id: string): Promise<ProfileStatus>;
  list(): Promise<ProfileStatus[]>;
  login(id: string): Promise<ProfileStatus>;
  acquire(id: string, owner: string, options?: { start?: boolean }): Promise<ProfileLease>;
  leaseGeneration(id: string, owner: string): Promise<string | null>;
  release(id: string, owner: string, generation: string): Promise<boolean>;
  stop(id: string): Promise<ProfileStatus>;
  remove(id: string, confirmed: boolean): Promise<ProfileStatus>;
}
