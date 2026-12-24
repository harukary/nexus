import type {BrowserScope} from "./browser-scope.mjs";
import type {BrowserOptions,PageCommand} from "./browser-command.mjs";
export const BROWSER_TAB_IDLE_MS: number;
export type BrowserDisposition="retain"|"throttle"|"close";
export type BrowserMaintenanceResult={after:string;visited:number;throttled:number;closed:number;failures:number};
export type BrowserMaintenanceOptions={
  after?:string;limit?:number;idleMs?:number;expireMs?:number;shouldContinue?:()=>boolean;
  withOwner:(scope:BrowserScope,throttled:boolean,apply:(disposition:BrowserDisposition)=>Promise<void>)=>Promise<unknown>;
};
export function isPinnedExecutable(actual:string,executable:string,home:string):boolean;
export function releaseAgentBrowserVersion(actual:string,home:string):string|null;
export class BrowserSession {
  constructor(identity:{home:string;session:string;namespace:string},options:BrowserOptions,scope:BrowserScope);
  execute(command:PageCommand,batchSteps?:PageCommand[],authorize?:()=>Promise<void>):Promise<{session:string;status?:string;data?:unknown}>;
}
export function maintainBrowserSessions(nexusHome:string,options:BrowserMaintenanceOptions):Promise<BrowserMaintenanceResult>;
