export class BrowserError extends Error {
  readonly code: string;
  constructor(code: string, message: string);
}
export function browserFail(code: string, message: string): never;
import type {ThreadScope} from "../lib/thread-scope.mjs";
export type BrowserScope = {kind:"manual";name:string}|ThreadScope;
export function localGatewayReader(dotenv: NodeJS.ProcessEnv): (endpoint: string)=>Promise<unknown>;
export function resolveBrowserScope(input?: {env?:NodeJS.ProcessEnv;manualScope?:string;lookup?:(endpoint:string)=>Promise<unknown>}): Promise<BrowserScope>;
export function verifyBrowserScope(scope:BrowserScope,lookup?:(endpoint:string)=>Promise<unknown>):Promise<void>;
export function browserSessionIdentity(nexusHome:string,scope:BrowserScope,profile?:string|null): {home:string;namespace:string;session:string};
