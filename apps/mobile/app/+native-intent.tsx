// Pass system deep-link paths straight through to Expo Router.
export function redirectSystemPath({path}:{path:string;initial:boolean}):string|null{
  return path;
}
