import type {BrowserScope} from "./browser-scope.mjs";
export type FileScope={canonicalPath:string;workingDir:string;excludedPaths:string[];denySensitive:boolean;denyPrivatePaths:boolean};
export type UploadFile={path:string;dev:number;ino:number;bytes:number;mtime:number;ctime:number};
export function browserFileScope(scope:BrowserScope,env?:NodeJS.ProcessEnv,lookup?:(endpoint:string)=>Promise<unknown>):Promise<FileScope>;
export function resolveUploadFile(raw:string,options:{scope:FileScope|null;home:string;artifactDir:string;allowSensitive?:boolean}):UploadFile;
export function verifyUploadFile(file:UploadFile):void;
export function artifactDestination(dir:string,name:string):string;
export function confirmArtifact(file:string):{path:string;bytes:number};
