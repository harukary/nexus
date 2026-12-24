import fs from 'node:fs';
import path from 'node:path';

// Device-independent CLI tests must not discover or contact the host's devices.
export function isolatedMobileEnvironment(home: string): NodeJS.ProcessEnv {
  const bin = path.join(home, 'platform-tools');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'adb'), '#!/bin/sh\nprintf "List of devices attached\\n"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'which'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  return {
    ...process.env,
    NEXUS_HOME: home,
    ANDROID_HOME: home,
    ANDROID_SDK_ROOT: home,
    NEXUS_MOBILE_ROAMRUNCTL_COMMAND: '',
    NEXUS_MOBILE_IOS_UDID: '',
    NEXUS_MOBILE_ANDROID_SERIAL: '',
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`
  };
}
