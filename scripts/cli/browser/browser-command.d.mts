export type BrowserOptions={profile:string|null;manualScope?:string|undefined;confirm:boolean;unsafe:boolean;allowSensitive:boolean;domains?:string|undefined};
export type PageCommand={cmd:string;argv:string[]};
export function parseBrowserInvocation(argv:string[]):{options:BrowserOptions;argv:string[]};
export function validatePageCommand(argv:unknown,options:BrowserOptions,config?:{batch?:boolean}):PageCommand;
export function validateBrowserBatch(value:unknown,options:BrowserOptions):PageCommand[];
export function sanitizeBrowserResult(value:unknown,inputs?:string[]):unknown;
export function safePageData(command:PageCommand,data:unknown):unknown;
