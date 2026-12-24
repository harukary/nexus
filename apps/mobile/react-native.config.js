// Native autolinking and Expo configuration use the same selected build profile.
const {loadProfile}=require("./scripts/release/build-profile.cjs");
module.exports={dependencies:loadProfile().connect?{}:Object.fromEntries(
  ["@react-native-firebase/app","@react-native-firebase/auth","@react-native-google-signin/google-signin"]
    .map(name=>[name,{platforms:{ios:null,android:null}}])
)};
