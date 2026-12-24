import {createRequire} from "node:module";
import {describe,expect,it,vi} from "vitest";

const require=createRequire(import.meta.url);
const {ensureFirebaseBootstrap}=require("../plugins/with-firebase-bootstrap.js") as {
  ensureFirebaseBootstrap:(contents:string)=>string
};
const config=require("../app.config.js") as (input:{config:Record<string,unknown>})=>{plugins?:unknown[];ios?:{bundleIdentifier?:string};android?:{package?:string};extra?:{nexusStoreQA?:boolean}};
const sceneAppDelegate=`internal import Expo
import FirebaseCore
import React
import ReactAppDependencyProvider

@main
class AppDelegate: ExpoAppDelegate, ExpoReactNativeFactoryProvider {
  public override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    let delegate = ReactNativeDelegate()
    let factory = ExpoReactNativeFactory(delegate: delegate)
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }
}`;

describe("optional Apple sign-in entitlement",()=>{
  it("suppresses the installed Expo plugin only when Apple sign-in is disabled",()=>{
    const withoutApple=require("../plugins/without-apple-auth-entitlement.js");
    const applePlugin=require("expo-apple-authentication/app.plugin.js");
    const apple=applePlugin.default??applePlugin;
    const configWithNativeApple=apple({name:"Nexus",slug:"nexus"});
    expect(configWithNativeApple.mods?.ios?.entitlements).toBeTypeOf("function");
    const localOnly=apple(withoutApple({name:"Nexus",slug:"nexus"}));
    expect(localOnly.mods?.ios?.entitlements).toBeUndefined();
  });
});

describe("Firebase iOS bootstrap",()=>{
  it("initializes Firebase in the scene-based AppDelegate before React startup",()=>{
    const output=ensureFirebaseBootstrap(sceneAppDelegate);
    expect(output).toContain(") -> Bool {\n    FirebaseApp.configure()\n    let delegate");
    expect(output.match(/FirebaseApp\.configure\(\)/g)).toHaveLength(1);
    expect(output.match(/import FirebaseCore/g)).toHaveLength(1);
    expect(ensureFirebaseBootstrap(output)).toBe(output);
  });
  it("adds the import when needed and leaves an upstream initialization alone",()=>{
    const output=ensureFirebaseBootstrap(sceneAppDelegate.replace("import FirebaseCore\n",""));
    expect(output).toContain("import FirebaseCore\n");
    expect(output.match(/FirebaseApp\.configure\(\)/g)).toHaveLength(1);
    const upstream=sceneAppDelegate.replace("    let delegate","    FirebaseApp.configure()\n    let delegate");
    expect(ensureFirebaseBootstrap(upstream)).toBe(upstream);
  });
  it("fails the build if the launch hook changes rather than shipping broken sign-in",()=>{
    expect(()=>ensureFirebaseBootstrap(sceneAppDelegate.replace("didFinishLaunchingWithOptions launchOptions","unsupportedLaunchOptions launchOptions"))).toThrow("Cannot locate");
  });
  it("keeps the default QA configuration account-free",()=>{
    try{
      const input={config:{name:"Nexus",ios:{bundleIdentifier:"com.example.nexus"},android:{package:"com.example.nexus"},plugins:[]}};
      vi.stubEnv("NEXUS_BUILD_TARGET","local");
      vi.stubEnv("NEXUS_ENABLE_CLOUD_AUTH","true"); // obsolete variables cannot opt in
      expect(config(input).plugins).not.toContain("./plugins/with-firebase-bootstrap");
      expect(config(input).plugins).toContain("./plugins/without-apple-auth-entitlement");
      const local=config(input);
      expect(local.ios?.bundleIdentifier).toBe("com.example.nexus.qa");
      expect(local.android?.package).toBe("com.example.nexus.qa");
      expect(local.plugins).not.toContain("./plugins/with-firebase-bootstrap");
    }finally{vi.unstubAllEnvs();}
  });
});
