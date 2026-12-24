const {loadProfile}=require("./scripts/release/build-profile.cjs");
function applyProfile(config,profile){
  const {qa,connect,firebase,target}=profile;
  let next=qa?{...config,name:config.name+" QA",scheme:"nexus-qa",
    ios:{...config.ios,bundleIdentifier:config.ios.bundleIdentifier+".qa"},
    android:{...config.android,package:config.android.package+".qa"}}:config;
  const extra={...next.extra,nexusBuildTarget:target};
  delete extra.nexusConnect;
  if(connect)extra.nexusConnect=connect;
  next={...next,extra};
  if(connect){
    next={...next,
      ios:{...next.ios,googleServicesFile:firebase.iosPath,...(connect.auth.appleEnabled?{usesAppleSignIn:true}:{})},
      android:{...next.android,googleServicesFile:firebase.androidPath},
      plugins:[...(next.plugins??[]),
        ["expo-build-properties",{ios:{useFrameworks:"static"}}],
        ["@react-native-firebase/app",{ios:{disableSPM:true}}],
        "./plugins/with-firebase-bootstrap","@react-native-firebase/auth",
        "@react-native-google-signin/google-signin",
        connect.auth.appleEnabled?"expo-apple-authentication":"./plugins/without-apple-auth-entitlement",
        ["expo-notifications",{defaultChannel:"nexus-notifications",icon:"./assets/notification-icon.png"}]]};
  }else{
    next={...next,plugins:[...(next.plugins??[]),"./plugins/without-apple-auth-entitlement"]};
  }
  return next;
}
module.exports=({config})=>applyProfile(config,loadProfile());
module.exports.applyProfile=applyProfile;
